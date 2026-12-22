import { useEffect, useRef, useState } from 'react';

import { DialogField, DialogHint, selectClass } from '@/modules/workbench-shell/dialogs/DialogFrame';
import { DEFAULT_PORTS_DURATION, PORTS_PLACEHOLDER } from '@/modules/workbench-shell/dialogs/sharedPorts';
import { PREVIEW_DURATIONS, activePreviewPorts } from '@/modules/workbench-shell/model/sharedModel';
import type { WorkbenchSharedGrant } from '@/modules/workbench-shell/store';
import { Button, Input } from '@/shared/ui';

type SharedPortsEditorProps = {
  grant: WorkbenchSharedGrant;
  isBusy: boolean;
  /** `duration` is an index in `PREVIEW_DURATIONS`. */
  onSave: (ports: string, duration: number) => void;
  onCancel: () => void;
};

/** The web ports of one grant, changed in its row of the share dialog. */
export function SharedPortsEditor({ grant, isBusy, onSave, onCancel }: SharedPortsEditorProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  // The ports being typed, starting from the ones still shared.
  const [ports, setPorts] = useState(() => activePreviewPorts(grant.previews).join(', '));
  // For how long, an index in PREVIEW_DURATIONS.
  const [duration, setDuration] = useState(DEFAULT_PORTS_DURATION);

  useEffect(() => inputRef.current?.focus(), []);

  return (
    <div className="space-y-2 rounded-md border border-border p-3">
      <DialogField label={`共享给 ${grant.user ?? '对方'} 的网页端口`}>
        <Input
          ref={inputRef}
          type="text"
          maxLength={200}
          autoComplete="off"
          placeholder={PORTS_PLACEHOLDER}
          value={ports}
          onChange={(event) => setPorts(event.target.value)}
          onKeyDown={(event) => {
            // Enter saves these ports, not the new grant the dialog's form is for.
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (!isBusy) onSave(ports, duration);
          }}
        />
      </DialogField>
      <DialogField label="共享多久">
        <select className={selectClass} value={duration} onChange={(event) => setDuration(Number(event.target.value))}>
          {PREVIEW_DURATIONS.map(([label], index) => <option key={label} value={index}>{label}</option>)}
        </select>
      </DialogField>
      <DialogHint>留空就不再共享网页。改端口不影响会话本身的共享，对方已打开的会话页也不用重新打开。</DialogHint>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>取消</Button>
        <Button type="button" size="sm" disabled={isBusy} onClick={() => onSave(ports, duration)}>保存</Button>
      </div>
    </div>
  );
}
