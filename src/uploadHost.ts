'use strict';
/**
 * The file host that attachments are uploaded to, and every host whose links are
 * routed through our proxies. x0.at stays in the list so old messages still load.
 */
const UPLOAD_HOST = 'pomf2.lain.la';
const PROXIED_UPLOAD_HOSTS = [UPLOAD_HOST, 'x0.at'];

const escapeRegExp = (value) => value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

const isUploadHostUrl = (url) =>
    PROXIED_UPLOAD_HOSTS.some((host) =>
        new RegExp(`^https?://(?:www\\.)?${escapeRegExp(host)}/`, 'i').test(url)
    );

module.exports = { UPLOAD_HOST, PROXIED_UPLOAD_HOSTS, isUploadHostUrl };
