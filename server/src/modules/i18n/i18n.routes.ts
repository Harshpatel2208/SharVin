import { Router } from 'express';
import { i18nController } from './i18n.controller';
import { I18nPackService } from './i18n.service';

export function createI18nRouter(packs = new I18nPackService()) {
  const router = Router();
  const controller = i18nController(packs);
  router.get('/packs', controller.list);
  router.get('/packs/:code', controller.get);
  return router;
}
