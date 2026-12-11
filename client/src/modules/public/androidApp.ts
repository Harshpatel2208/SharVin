const ANDROID_SESSION = 'sharvin_android_app';
const androidLaunch = new URLSearchParams(window.location.search).get('sharvin_android') === '1'
  || document.referrer.replace(/\/$/, '') === 'android-app://app.sharvin.b2b';

export const isSharVinAndroidApp = (() => {
  try {
    if (androidLaunch) sessionStorage.setItem(ANDROID_SESSION, '1');
    return androidLaunch || sessionStorage.getItem(ANDROID_SESSION) === '1';
  } catch {
    return androidLaunch;
  }
})();
