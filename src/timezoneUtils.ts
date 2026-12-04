'use strict';
const geoip = require('geoip-lite');
const { getTemplate, renderTemplate } = require('../pages/utils');

// Constants for date/time calculations
const MILLISECONDS_PER_DAY = 1000 * 60 * 60 * 24;

// Cache Intl.DateTimeFormat instances by timezone — construction is expensive in V8
// (ICU data initialization). Reusing the same formatter for a given timezone is much
// faster and safe since formatters are stateless.
const _dateFormatterCache = new Map();

// The same for the formatters behind message timestamps and date separators.
// date.toLocaleString(locale, options) builds a new formatter on every call,
// and a channel page formats a timestamp for every message on it.
const _formatterCache = new Map();
const FORMATTER_CACHE_MAX = 2000;

const TIME_FORMAT = { hour: 'numeric', minute: '2-digit', hour12: true };
const SHORT_DATE_FORMAT = { month: '2-digit', day: '2-digit', year: '2-digit' };
const LONG_DATE_FORMAT = { month: 'long', day: 'numeric', year: 'numeric' };

// Formats like date.toLocaleString('en-US', { timeZone, ...format }), and
// throws the same RangeError for a timezone Intl doesn't know.
function formatInTimezone(date, timeZone, format) {
    let formatters = _formatterCache.get(timeZone);
    if (!formatters) {
        if (_formatterCache.size >= FORMATTER_CACHE_MAX) {
            _formatterCache.delete(_formatterCache.keys().next().value);
        }
        formatters = new Map();
        _formatterCache.set(timeZone, formatters);
    }
    let formatter = formatters.get(format);
    if (!formatter) {
        formatter = new Intl.DateTimeFormat('en-US', { timeZone, ...format });
        formatters.set(format, formatter);
    }
    return formatter.format(date);
}

// Cache the system's default timezone at module load — avoids constructing a new
// Intl.DateTimeFormat() instance on every formatDateWithTimezone/areDifferentDays call.
const _systemTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * Get client's IP address from request, handling proxies
 * @param {Object} req - HTTP request object
 * @returns {string} - Client IP address
 */
function getClientIP(req) {
    // Behind a reverse proxy, the last X-Forwarded-For entry is the one our
    // own proxy appended; earlier entries can be spoofed by the client.
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) {
        const lastHop = String(forwarded).split(',').pop().trim();
        if (lastHop) return lastHop;
    }

    const realIP = req.headers['x-real-ip'];
    if (realIP) {
        return realIP;
    }

    // Fallback to socket remote address
    return req.socket?.remoteAddress || '127.0.0.1';
}

/**
 * Check if an IP address is private/local
 * @param {string} ip - IP address
 * @returns {boolean} - True if private/local, false otherwise
 */
function isPrivateIP(ip) {
    // IPv4 localhost
    if (ip === '127.0.0.1') return true;

    // IPv6 localhost
    if (ip === '::1') return true;

    // IPv4 private ranges
    if (ip.startsWith('192.168.')) return true;
    if (ip.startsWith('10.')) return true;

    // IPv4 172.16.0.0/12 range (172.16.x.x to 172.31.x.x)
    const parts = ip.split('.');
    if (parts.length === 4 && parts[0] === '172') {
        const second = parseInt(parts[1], 10);
        if (second >= 16 && second <= 31) return true;
    }

    // IPv6 private ranges
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // fc00::/7
    if (ip.startsWith('fe80:')) return true; // fe80::/10

    return false;
}

/**
 * Get timezone from request (cookie, query param, or IP address)
 * @param {Object} req - HTTP request object
 * @returns {string|null} - Timezone (e.g., 'America/New_York') or null if not found
 */
function getTimezoneFromIP(req) {
    const { parseCookies } = require('../pages/utils');
    const cookies = parseCookies(req);
    let queryTimezone = null;
    try {
        queryTimezone = new URL(req.url, 'http://localhost').searchParams.get('timezone');
    } catch {
        // Malformed request URL: ignore the query parameter.
    }

    // 1. Check for 'timezone' cookie
    if (cookies.timezone && cookies.timezone !== 'null') {
        return cookies.timezone;
    }

    // 2. Check for 'timezone' query parameter
    if (queryTimezone && queryTimezone !== 'null') {
        return queryTimezone;
    }

    // 3. Fallback to GeoIP based on IP address
    const ip = getClientIP(req);
    if (isPrivateIP(ip)) {
        return null; // Will use default behavior (system timezone)
    }

    const geo = geoip.lookup(ip);
    if (geo && geo.timezone) {
        return geo.timezone;
    }

    return null;
}

/**
 * Extract date components (year, month, day) in a specific timezone
 * @param {Date} date - Date object
 * @param {string} timezone - Timezone string
 * @returns {Object} - Object with year, month (1-indexed), and day
 */
function getDateComponentsInTimezone(date, timezone) {
    const formatter =
        _dateFormatterCache.get(timezone) ??
        (() => {
            const f = new Intl.DateTimeFormat('en-US', {
                timeZone: timezone,
                year: 'numeric',
                month: 'numeric',
                day: 'numeric',
            });
            _dateFormatterCache.set(timezone, f);
            return f;
        })();
    const parts = formatter.formatToParts(date);
    const year = parseInt(parts.find((p) => p.type === 'year').value, 10);
    const month = parseInt(parts.find((p) => p.type === 'month').value, 10); // 1-indexed (1-12)
    const day = parseInt(parts.find((p) => p.type === 'day').value, 10);
    return { year, month, day };
}

/**
 * Format a date with timezone - Discord style
 * @param {Date} date - Date object to format
 * @param {string|null} timezone - Timezone string (e.g., 'America/New_York') or null for default
 * @returns {string} - Formatted date string (e.g., "Today at 12:30PM", "Yesterday at 3:45AM", "01/15/26, 9:00PM")
 */
function formatDateWithTimezone(date, timezone) {
    try {
        const userTimezone = timezone || _systemTimezone;

        // Get current date/time
        const now = new Date();

        // Extract date components in the target timezone for both dates
        const messageComps = getDateComponentsInTimezone(date, userTimezone);
        const todayComps = getDateComponentsInTimezone(now, userTimezone);

        // Create date-only objects in UTC for comparison
        // Note: Date.UTC expects 0-indexed months (0-11), so we subtract 1
        const messageDateOnly = Date.UTC(
            messageComps.year,
            messageComps.month - 1,
            messageComps.day
        );
        const todayDateOnly = Date.UTC(todayComps.year, todayComps.month - 1, todayComps.day);

        // Calculate difference in days
        const diffTime = todayDateOnly - messageDateOnly;
        const diffDays = Math.round(diffTime / MILLISECONDS_PER_DAY);

        // Format time part (e.g., "12:30PM")
        const timeStr = formatInTimezone(date, userTimezone, TIME_FORMAT);

        if (diffDays === 0) {
            // Today - just show time
            return timeStr;
        } else if (diffDays === 1) {
            // Yesterday
            return `Yesterday at ${timeStr}`;
        } else {
            // 2+ days ago - use locale-aware date format
            const dateStr = formatInTimezone(date, userTimezone, SHORT_DATE_FORMAT);
            return `${dateStr}, ${timeStr}`;
        }
    } catch (err) {
        // If timezone is invalid, fall back to default format
        console.error('Error formatting date with timezone:', err);
        return `${date.toLocaleTimeString('en-US')} ${date.toDateString()}`;
    }
}

/**
 * Format a date separator for display between different days
 * @param {Date} date - Date object to format
 * @param {string|null} timezone - Timezone string (e.g., 'America/New_York') or null for default
 * @returns {string} - Formatted date separator string (e.g., "January 25, 2026")
 */
function formatDateSeparator(date, timezone) {
    try {
        const userTimezone = timezone || _systemTimezone;

        return formatInTimezone(date, userTimezone, LONG_DATE_FORMAT);
    } catch (err) {
        console.error('Error formatting date separator:', err);
        return date.toDateString();
    }
}

/**
 * Check if two dates are on different days in the given timezone
 * @param {Date} date1 - First date
 * @param {Date} date2 - Second date or null (if null, always returns true)
 * @param {string|null} timezone - Timezone string or null for default
 * @returns {boolean} - True if dates are on different days (or date2 is null)
 */
function areDifferentDays(date1, date2, timezone) {
    if (!date2) {
        return true; // First message, always show separator
    }

    try {
        const userTimezone = timezone || _systemTimezone;

        // Extract date components for both dates
        const comp1 = getDateComponentsInTimezone(date1, userTimezone);
        const comp2 = getDateComponentsInTimezone(date2, userTimezone);

        // Compare year, month, and day
        return comp1.year !== comp2.year || comp1.month !== comp2.month || comp1.day !== comp2.day;
    } catch (err) {
        console.error('Error comparing dates:', err);
        return false;
    }
}

/**
 * Format a timestamp for use in forwarded message origin footers.
 * Shows time only (e.g. "12:20 PM") if the message was sent today,
 * otherwise shows date only (e.g. "01/15/26") with no time component.
 * @param {Date} date - Date object to format
 * @param {string|null} timezone - Timezone string or null for default
 * @returns {string} - Formatted time or date string
 */
function formatForwardedTimestamp(date, timezone) {
    try {
        const userTimezone = timezone || _systemTimezone;

        const now = new Date();
        const messageComps = getDateComponentsInTimezone(date, userTimezone);
        const todayComps = getDateComponentsInTimezone(now, userTimezone);

        const messageDateOnly = Date.UTC(
            messageComps.year,
            messageComps.month - 1,
            messageComps.day
        );
        const todayDateOnly = Date.UTC(todayComps.year, todayComps.month - 1, todayComps.day);
        const diffDays = Math.round((todayDateOnly - messageDateOnly) / MILLISECONDS_PER_DAY);

        if (diffDays === 0) {
            return date.toLocaleString('en-US', {
                timeZone: userTimezone,
                hour: 'numeric',
                minute: '2-digit',
                hour12: true,
            });
        } else {
            return date.toLocaleString('en-US', {
                timeZone: userTimezone,
                month: '2-digit',
                day: '2-digit',
                year: '2-digit',
            });
        }
    } catch (err) {
        console.error('Error formatting forwarded timestamp:', err);
        return date.toLocaleDateString('en-US');
    }
}

/**
 * Format Discord-style timestamp with different formats
 * @param {number} unixTimestamp - Unix timestamp (seconds)
 * @param {string} format - Format style: 'S', 'f', 'F', 'R', 'd', 'D', 't', 'T'
 * @param {string|null} timezone - Timezone string or null for default
 * @returns {string} - Formatted timestamp string
 */
// Newer ICU versions already put "at" and a narrow no-break space inside
// toLocaleString output, so date and time are formatted separately and joined
// by hand; the no-break space renders as a box on some older consoles.
function formatDatePart(date, timeZone, withWeekday) {
    return date.toLocaleDateString('en-US', {
        timeZone,
        ...(withWeekday ? { weekday: 'long' } : {}),
        year: 'numeric',
        month: 'long',
        day: 'numeric',
    });
}

function formatTimePart(date, timeZone) {
    return date
        .toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit', hour12: true })
        .replace(/[\u202f\u00a0]/g, ' ');
}

function formatDiscordTimestamp(unixTimestamp, format, timezone) {
    try {
        const date = new Date(unixTimestamp * 1000);
        const userTimezone = timezone || _systemTimezone;
        const now = new Date();

        switch (format) {
            case 'S': // Short date/time: 3/18/26, 3:05:06 PM
                return date.toLocaleString('en-US', {
                    timeZone: userTimezone,
                    month: '2-digit',
                    day: '2-digit',
                    year: '2-digit',
                    hour: 'numeric',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: true,
                });
            case 'f': // Long date/time: March 18, 2026 at 3:06 PM
                return `${formatDatePart(date, userTimezone, false)} at ${formatTimePart(date, userTimezone)}`;
            case 'F': // Full date/time: Wednesday, March 18, 2026 at 3:06 PM
                return `${formatDatePart(date, userTimezone, true)} at ${formatTimePart(date, userTimezone)}`;
            case 'R': {
                // Relative time, worded like Discord: "5 minutes ago" / "in 5 minutes"
                const diffNow = date.getTime() - now.getTime();
                const seconds = Math.abs(Math.floor(diffNow / 1000));
                const minutes = Math.floor(seconds / 60);
                const hours = Math.floor(minutes / 60);
                const days = Math.floor(hours / 24);
                const months = Math.floor(days / 30);
                const years = Math.floor(days / 365);

                const [amount, unit, article] =
                    seconds < 60
                        ? [seconds, 'second', 'a']
                        : minutes < 60
                          ? [minutes, 'minute', 'a']
                          : hours < 24
                            ? [hours, 'hour', 'an']
                            : days < 30
                              ? [days, 'day', 'a']
                              : months < 12
                                ? [months, 'month', 'a']
                                : [years, 'year', 'a'];
                const phrase = amount === 1 ? `${article} ${unit}` : `${amount} ${unit}s`;
                return diffNow < 0 ? `${phrase} ago` : `in ${phrase}`;
            }
            case 'd': // Short date: 3/18/26
                return date.toLocaleString('en-US', {
                    timeZone: userTimezone,
                    month: '2-digit',
                    day: '2-digit',
                    year: '2-digit',
                });
            case 'D': // Long date: March 18, 2026
                return date.toLocaleString('en-US', {
                    timeZone: userTimezone,
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                });
            case 't': // Short time: 3:05 PM
                return date.toLocaleString('en-US', {
                    timeZone: userTimezone,
                    hour: 'numeric',
                    minute: '2-digit',
                    hour12: true,
                });
            case 'T': // Long time: 3:05:06 PM
                return date.toLocaleString('en-US', {
                    timeZone: userTimezone,
                    hour: 'numeric',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: true,
                });
            default: // Default to S format
                return formatDiscordTimestamp(unixTimestamp, 'S', timezone);
        }
    } catch (err) {
        console.error('Error formatting Discord timestamp:', err);
        return String(unixTimestamp);
    }
}

/**
 * Replace Discord timestamp tags with formatted timestamps
 * @param {string} text - Text containing <t:timestamp:format> tags
 * @param {string|null} timezone - Timezone string or null for default
 * @returns {string} - Text with timestamps formatted
 */
function replaceDiscordTimestamps(text, timezone) {
    if (!text || typeof text !== 'string') return text;

    return text.replace(/<t:(\d+):?([A-Za-z])?>/g, (match, timestamp, format) => {
        const ts = parseInt(timestamp, 10);
        const fmt = format || 'f';
        const formatted = formatDiscordTimestamp(ts, fmt, timezone);
        return renderTemplate(getTemplate('timestamp-span', 'misc'), {
            FORMATTED_TIME: formatted,
        });
    });
}

module.exports = {
    getClientIP,
    getTimezoneFromIP,
    formatDateWithTimezone,
    formatDateSeparator,
    areDifferentDays,
    formatForwardedTimestamp,
    formatDiscordTimestamp,
    replaceDiscordTimestamps,
};
