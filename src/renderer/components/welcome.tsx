import { useQueryClient } from '@tanstack/react-query';
import { useLocale } from '@/i18n/index.tsx';
import { call } from '@/lib/api.ts';
import { useErrorText } from '@/lib/queries.ts';
import { show, toast } from '@/lib/store.ts';
import { Logo } from './logo.tsx';
import { Button } from './ui/button.tsx';

export function useInstallSample() {
  const client = useQueryClient();
  const errorText = useErrorText();
  const { t } = useLocale();
  return async () => {
    try {
      const { scenarioIds } = await call('sample.install', null);
      await client.invalidateQueries({ queryKey: ['entities'] });
      show('scenarios', scenarioIds[0] ?? null);
      toast('ok', t.settings.sampleDone);
    } catch (e) {
      toast('bad', errorText(e));
    }
  };
}

/** Shown where nothing was made yet. The sample is offered only while the app is empty. */
export function Welcome({ sample, action, onCreate }: { sample: boolean; action: string; onCreate: () => void }) {
  const { t } = useLocale();
  const install = useInstallSample();
  return (
    <div className="grid h-full place-items-center p-8">
      <div className="grid max-w-md gap-4">
        {sample && <Logo name className="mb-2 h-10 justify-self-start" />}
        <h1 className="font-semibold text-2xl leading-snug">{sample ? t.welcome.title : t.common.empty}</h1>
        {sample && <p className="text-muted-foreground">{t.welcome.text}</p>}
        <div className="flex flex-wrap gap-2">
          {sample && (
            <Button variant="primary" onClick={() => void install()}>
              {t.welcome.sample}
            </Button>
          )}
          <Button variant={sample ? 'outline' : 'primary'} onClick={onCreate}>
            {action}
          </Button>
        </div>
      </div>
    </div>
  );
}
