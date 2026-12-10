export const indianLanguages = {
  en: { name: 'English', nativeName: 'English', dir: 'ltr', builtIn: true },
  as: { name: 'Assamese', nativeName: 'অসমীয়া', dir: 'ltr', builtIn: false },
  bn: { name: 'Bengali', nativeName: 'বাংলা', dir: 'ltr', builtIn: false },
  brx: { name: 'Bodo', nativeName: 'बड़ो', dir: 'ltr', builtIn: false },
  doi: { name: 'Dogri', nativeName: 'डोगरी', dir: 'ltr', builtIn: false },
  gu: { name: 'Gujarati', nativeName: 'ગુજરાતી', dir: 'ltr', builtIn: true },
  hi: { name: 'Hindi', nativeName: 'हिन्दी', dir: 'ltr', builtIn: true },
  kn: { name: 'Kannada', nativeName: 'ಕನ್ನಡ', dir: 'ltr', builtIn: false },
  ks: { name: 'Kashmiri', nativeName: 'کٲشُر / कॉशुर', dir: 'rtl', builtIn: false },
  gom: { name: 'Konkani', nativeName: 'कोंकणी', dir: 'ltr', builtIn: false },
  mai: { name: 'Maithili', nativeName: 'मैथिली', dir: 'ltr', builtIn: false },
  ml: { name: 'Malayalam', nativeName: 'മലയാളം', dir: 'ltr', builtIn: false },
  mni: { name: 'Manipuri', nativeName: 'ꯃꯩꯇꯩꯂꯣꯟ', dir: 'ltr', builtIn: false },
  mr: { name: 'Marathi', nativeName: 'मराठी', dir: 'ltr', builtIn: false },
  ne: { name: 'Nepali', nativeName: 'नेपाली', dir: 'ltr', builtIn: false },
  or: { name: 'Odia', nativeName: 'ଓଡ଼ିଆ', dir: 'ltr', builtIn: false },
  pa: { name: 'Punjabi', nativeName: 'ਪੰਜਾਬੀ', dir: 'ltr', builtIn: false },
  sa: { name: 'Sanskrit', nativeName: 'संस्कृतम्', dir: 'ltr', builtIn: false },
  sat: { name: 'Santali', nativeName: 'ᱥᱟᱱᱛᱟᱲᱤ', dir: 'ltr', builtIn: false },
  sd: { name: 'Sindhi', nativeName: 'سنڌي', dir: 'rtl', builtIn: false },
  ta: { name: 'Tamil', nativeName: 'தமிழ்', dir: 'ltr', builtIn: false },
  te: { name: 'Telugu', nativeName: 'తెలుగు', dir: 'ltr', builtIn: false },
  ur: { name: 'Urdu', nativeName: 'اردو', dir: 'rtl', builtIn: false },
} as const;

export type IndianLanguage = keyof typeof indianLanguages;
export const indianLanguageCodes = Object.keys(indianLanguages) as IndianLanguage[];
export function isIndianLanguage(code: unknown): code is IndianLanguage {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(indianLanguages, code);
}
