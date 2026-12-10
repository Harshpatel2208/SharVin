import type { Request, Response, NextFunction } from 'express';
import { isIndianLanguage } from './indian-languages';
import { TranslationUnavailable } from './translation-providers';
import type { I18nPackService } from './i18n.service';

export function i18nController(packs: I18nPackService) {
  return {
    async list(_req: Request, res: Response, next: NextFunction) {
      try {
        res.set('Cache-Control', 'no-store').json(await packs.list());
      } catch (error) { next(error); }
    },
    async get(req: Request, res: Response, next: NextFunction) {
      const code = req.params.code;
      if (!isIndianLanguage(code)) {
        res.status(400).json({ success: false, message: 'Choose English or a supported Indian language.' });
        return;
      }
      try {
        res.set('Cache-Control', 'no-store').json(await packs.get(code));
      } catch (error) {
        if (error instanceof TranslationUnavailable) {
          res.status(503).json({ success: false, message: error.message });
          return;
        }
        next(error);
      }
    },
  };
}
