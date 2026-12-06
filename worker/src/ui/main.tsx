import './layers.css';
import './styles.css';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { InternationalizationProvider } from '@astryxdesign/core/i18n';
import { Theme } from '@astryxdesign/core/theme';
import { stoneTheme } from '@astryxdesign/theme-stone/built';
import { App } from './App';
import {
  ThemeModeContext,
  UiErrorBoundary,
  type ThemeMode,
} from './components/ui/primitives';
import {
  I18nProvider,
  isRtlLang,
  preloadInitialLocale,
  useI18n,
} from './i18n';

const THEME_STORAGE_KEY = 'wortlaut_theme_mode';

function loadInitialThemeMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return 'dark';
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1000,
      refetchOnWindowFocus: false,
    },
  },
});

function AstryxLocaleBridge({
  mode,
  children,
}: {
  mode: ThemeMode;
  children: React.ReactNode;
}) {
  const { lang, localeTag, tr } = useI18n();
  const skipLabel = tr('Zum Inhalt springen', 'Skip to content');
  return (
    <InternationalizationProvider
      locale={localeTag}
      dir={isRtlLang(lang) ? 'rtl' : 'ltr'}
      overrides={{
        [localeTag]: {
          '@astryx.appShell.skipToContent': skipLabel,
        },
      }}
    >
      <Theme theme={stoneTheme} mode={mode}>
        {children}
      </Theme>
    </InternationalizationProvider>
  );
}

function Root() {
  const [mode, setModeState] = useState<ThemeMode>(loadInitialThemeMode);

  const setMode = (next: ThemeMode) => {
    setModeState(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  };

  return (
    <ThemeModeContext.Provider value={{ mode, setMode }}>
      <I18nProvider>
        <AstryxLocaleBridge mode={mode}>
          <QueryClientProvider client={queryClient}>
            <UiErrorBoundary>
              <App />
            </UiErrorBoundary>
          </QueryClientProvider>
        </AstryxLocaleBridge>
      </I18nProvider>
    </ThemeModeContext.Provider>
  );
}

const container = document.getElementById('root');
if (container) {
  void preloadInitialLocale().finally(() => {
    createRoot(container).render(
      <React.StrictMode>
        <Root />
      </React.StrictMode>
    );
  });
}
