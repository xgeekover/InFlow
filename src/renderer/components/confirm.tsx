import { useLocale } from '@/i18n/index.tsx';
import { useRemove } from '@/lib/queries.ts';
import type { EntityKind } from '../../shared/model.ts';
import { Button } from './ui/button.tsx';
import { Dialog } from './ui/misc.tsx';

export function Confirm({
  open,
  onClose,
  title,
  text,
  action,
  onConfirm,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  text: string;
  action: string;
  onConfirm: () => void;
}) {
  const { t } = useLocale();
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      footer={
        <>
          <Button onClick={onClose}>{t.common.cancel}</Button>
          <Button variant="danger" className="border" onClick={onConfirm}>
            {action}
          </Button>
        </>
      }
    >
      {text}
    </Dialog>
  );
}
export function ConfirmRemove({
  open,
  onClose,
  kind,
  id,
  name,
  onRemoved,
}: {
  open: boolean;
  onClose: () => void;
  kind: EntityKind;
  id: string;
  name: string;
  onRemoved?: () => void;
}) {
  const { t } = useLocale();
  const remove = useRemove();
  return (
    <Confirm
      open={open}
      onClose={onClose}
      title={name}
      text={t.common.confirmRemove}
      action={t.common.remove}
      onConfirm={() => remove.mutate({ kind, id }, { onSuccess: onRemoved, onSettled: onClose })}
    />
  );
}
