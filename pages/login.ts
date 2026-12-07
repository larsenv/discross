'use strict';
const escape = require('escape-html');

const auth = require('../src/authentication');
const {
    renderTemplate,
    render,
    getPageThemeAttr,
    loadAndRenderPageTemplate,
    getTemplate,
    generateSEOMetadata,
    toLocalPath,
} = require('./utils');

const { simpleToggleLabel, simpleToggleMode } = require('./retroHtml');
const login_template = loadAndRenderPageTemplate('login', 'auth');
const logged_out_template = getTemplate('logged-out', 'index');

exports.processLogin = async function (bot, req, res, args) {
    const discordID = await auth.checkAuth(req, res, true); // true means that the user isn't redirected to the login page
    if (discordID) {
        res.writeHead(302, { Location: '/server/', 'Content-Type': 'text/html' });
        res.end(
            render('misc/redirect-page', {
                REDIRECT_URL: '/server/',
            })
        );
    } else {
        const parsedurl = new URL(req.url, 'http://localhost');
        const rawRedirect = parsedurl.searchParams.get('redirect');
        const redirectUrl = escape(rawRedirect ? toLocalPath(rawRedirect, '/server/') : '/server/');
        const rawErrorText = parsedurl.searchParams.get('errortext');
        const errorHtml = rawErrorText
            ? render('login/error', {
                  ERROR_MESSAGE: escape(rawErrorText).replaceAll(
                      '\n',
                      getTemplate('line-break', 'misc')
                  ),
              })
            : '';
        const pageTitle = 'Login - Discross';
        const response = renderTemplate(login_template, {
            MENU_OPTIONS: logged_out_template,
            REDIRECT_URL: redirectUrl,
            ERROR: errorHtml,
            WHITE_THEME_ENABLED: getPageThemeAttr(req),
            PAGE_TITLE: pageTitle,
            SIMPLE_MODE_NEXT: simpleToggleMode(req),
            SIMPLE_TOGGLE_LABEL: simpleToggleLabel(req),
            SEO_METADATA: generateSEOMetadata(req, {
                title: pageTitle,
                description: 'Login to your Discross account to access Discord on any device.',
            }),
        });
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(response);
    }
};
