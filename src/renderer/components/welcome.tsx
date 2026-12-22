import { useQueryClient } from '@tanstack/react-query';
import { useLocale } from '@/i18n/index.tsx';
import { call } from '@/lib/api.ts';
import { useErrorText } from '@/lib/queries.ts';
import { toast, useStore } from '@/lib/store.ts';
import { Button } from './ui/button.tsx';

export function useInstallSample() {
  const client = useQueryClient();
  const errorText = useErrorText();
  const { t } = useLocale();
  return async () => {
    try {
      const { scenarioIds } = await call('sample.install', null);
      await client.invalidateQueries({ queryKey: ['entities'] });
      useStore.setState({ scenarioId: scenarioIds[0] ?? null });
      toast('ok', t.settings.sampleDone);
    } catch (e) {
      toast('bad', errorText(e));
    }
  };
}

export function Welcome({ onCreate }: { onCreate: () => void }) {
  const { t } = useLocale();
  const install = useInstallSample();
  return (
    <div className="grid h-full place-items-center p-8">
      <div className="grid max-w-md gap-4">
        <h1 className="font-semibold text-2xl leading-snug">{t.welcome.title}</h1>
        <p className="text-muted-foreground">{t.welcome.text}</p>
        <div className="flex gap-2">
          <Button variant="primary" onClick={() => void install()}>
            {t.welcome.sample}
          </Button>
          <Button onClick={onCreate}>{t.welcome.newScenario}</Button>
        </div>
      </div>
    </div>
  );
}
