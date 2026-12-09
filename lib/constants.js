'use strict';

const API_ORIGIN = 'https://creartai.com';
const API_BASE = `${API_ORIGIN}/api`;

const FIREBASE = {
  projectNumber: '632286816849',
  webAppId: '1:632286816849:web:40c6478a9bf3273297a670',
  webApiKey: 'AIzaSyCgs_sp_lvp6tZKZkRQwenaRV_R1rsvhR4',
  recaptchaSiteKey: '6LcWTiQtAAAAAG2ngF0X6Uuocxr6YabF5sFYFGjE',
};

const FIREBASE_APP_CHECK_EXCHANGE =
  `https://firebaseappcheck.googleapis.com/v1/projects/${FIREBASE.projectNumber}` +
  `/apps/${FIREBASE.webAppId}:exchangeRecaptchaEnterpriseToken?key=${FIREBASE.webApiKey}`;

const DEFAULT_VIDEO_MODEL = 'pixverse_v6_text_to_video';
const DEFAULT_ANIMATE_MODEL = 'pixverse_v6_image_to_video';
const TOKEN_REFRESH_MARGIN_MS = 120 * 1000;

module.exports = {
  API_ORIGIN,
  API_BASE,
  FIREBASE,
  FIREBASE_APP_CHECK_EXCHANGE,
  DEFAULT_VIDEO_MODEL,
  DEFAULT_ANIMATE_MODEL,
  TOKEN_REFRESH_MARGIN_MS,
};
