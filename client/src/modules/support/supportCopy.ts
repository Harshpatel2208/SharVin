import { useI18n } from '../../i18n/I18nContext';

const copy = {
  en: {
    contact: 'Contact SharVin', intro: 'Tell us what you need help with. Our team will reply to your email.',
    name: 'Your name', email: 'Email address', subject: 'Subject', message: 'Describe your issue',
    send: 'Send message', sending: 'Sending…', success: 'Message sent. Your reference is',
    failure: 'Could not send your message. Please try again.', home: 'Back to Home',
    privacy: 'Please do not include passwords, payment details or other sensitive information.',
  },
  gu: {
    contact: 'SharVin નો સંપર્ક કરો', intro: 'તમને શેમાં મદદ જોઈએ છે તે જણાવો. અમારી ટીમ તમારા ઇમેઇલ પર જવાબ આપશે.',
    name: 'તમારું નામ', email: 'ઇમેઇલ સરનામું', subject: 'વિષય', message: 'તમારી સમસ્યા લખો',
    send: 'મેસેજ મોકલો', sending: 'મોકલી રહ્યા છીએ…', success: 'મેસેજ મોકલાયો. તમારો સંદર્ભ નંબર',
    failure: 'મેસેજ મોકલી શકાયો નથી. ફરી પ્રયાસ કરો.', home: 'હોમ પર પાછા જાઓ',
    privacy: 'પાસવર્ડ, પેમેન્ટની વિગતો કે બીજી ખાનગી માહિતી લખશો નહીં.',
  },
  hi: {
    contact: 'SharVin से संपर्क करें', intro: 'बताएँ कि आपको किस चीज़ में मदद चाहिए। हमारी टीम आपके ईमेल पर जवाब देगी।',
    name: 'आपका नाम', email: 'ईमेल पता', subject: 'विषय', message: 'अपनी समस्या लिखें',
    send: 'संदेश भेजें', sending: 'भेज रहे हैं…', success: 'संदेश भेज दिया गया। आपका संदर्भ नंबर',
    failure: 'संदेश नहीं भेजा जा सका। फिर कोशिश करें।', home: 'होम पर वापस जाएँ',
    privacy: 'पासवर्ड, भुगतान की जानकारी या अन्य निजी जानकारी न लिखें।',
  },
};

export function useSupportCopy() {
  const { language } = useI18n();
  return copy[language === 'gu' || language === 'hi' ? language : 'en'];
}
