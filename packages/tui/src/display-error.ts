import { translate, type DisplayLocale } from './display-locale.js';

export class TuiDisplayError extends Error {
  constructor(readonly displayKey: string, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export function displayErrorMessage(error: unknown, locale: DisplayLocale = 'en'): string {
  if (error instanceof TuiDisplayError) return translate(locale, error.displayKey);
  return error instanceof Error ? error.message : String(error);
}
