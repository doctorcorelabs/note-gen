import {getRequestConfig} from 'next-intl/server';
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  isSupportedLocale,
  loadMessagesWithFallback,
} from './config';

export const locales = SUPPORTED_LOCALES;
export const defaultLocale = DEFAULT_LOCALE;

// The app does not use [locale] routing: the active locale lives in
// localStorage and the client provider (NextIntlProvider) renders it.
// This server config therefore never 404s on an unknown or missing
// locale. It resolves to the default locale explicitly and returns it
// as part of the config contract, so a future server component that
// calls getTranslations does not fail closed on an empty locale.
export default getRequestConfig(async ({requestLocale}) => {
  const requested = await requestLocale;
  const resolvedLocale = requested && isSupportedLocale(requested)
    ? requested
    : DEFAULT_LOCALE;

  return {
    locale: resolvedLocale,
    messages: await loadMessagesWithFallback(resolvedLocale),
  };
});
