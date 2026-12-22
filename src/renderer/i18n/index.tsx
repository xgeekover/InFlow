import { createContext, type ReactNode, useContext } from 'react';
import en from './en.ts';
import ko, { type Locale } from './ko.ts';

export type Lang = 'ko' | 'en';
const TABLE: Record<Lang, Locale> = { ko, en };
const Context = createContext<{ lang: Lang; t: Locale }>({ lang: 'ko', t: ko });

export function LocaleProvider({ lang, children }: { lang: Lang; children: ReactNode }) {
  return <Context value={{ lang, t: TABLE[lang] }}>{children}</Context>;
}
export const useLocale = () => useContext(Context);
