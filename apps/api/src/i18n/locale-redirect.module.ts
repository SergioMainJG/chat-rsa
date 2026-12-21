import { Module } from '@nestjs/common';

import { LocaleRedirectController } from './locale-redirect.controller.js';

@Module({
  controllers: [LocaleRedirectController],
})
export class LocaleRedirectModule {}
