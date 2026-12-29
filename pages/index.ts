'use strict';
const {
    renderTemplate,
    getPageThemeAttr,
    loadAndRenderPageTemplate,
    getTemplate,
    generateSEOMetadata,
    SITE_TITLE,
    SITE_DESCRIPTION,
} = require('./utils');
const escape = require('escape-html');
const auth = require('../src/authentication');

const index_template = loadAndRenderPageTemplate('index');

const logged_in_template = getTemplate('logged-in', 'index');
const logged_out_template = getTemplate('logged-out', 'index');

exports.processIndex = async function (bot, req, res, args) {
    const discordID = await auth.checkAuth(req, res, true); // true means that the user isn't redirected to the login page
    const menuOptions = discordID
        ? renderTemplate(logged_in_template, { USER: escape(await auth.getUsername(discordID)) })
        : logged_out_template;
    const response = renderTemplate(index_template, {
        MENU_OPTIONS: menuOptions,
        WHITE_THEME_ENABLED: getPageThemeAttr(req),
        PAGE_TITLE: SITE_TITLE,
        SEO_METADATA: generateSEOMetadata(req, {
            title: SITE_TITLE,
            description: SITE_DESCRIPTION,
        }),
    });
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(response);
};
