import type { Action } from '@/lib/types/action';
import { useSceneRuntimeErrors } from '@/lib/store/scene-runtime-errors';
import { useWidgetIframeStore } from '@/lib/store/widget-iframe';

const cueTypes = new Set(['widget_highlight', 'widget_setState', 'widget_annotation', 'widget_reveal']);
export const isRecordedWidgetCue = (action: Action) => cueTypes.has(action.type);

type Sender = ReturnType<typeof useWidgetIframeStore.getState>['sendMessageByScene'][string];
type WidgetLoad = { sceneId: string; frame: HTMLIFrameElement; send: Sender };
const loaded = new Map<string, WidgetLoad>();

export function noteRecordingWidgetLoad(sceneId: string, frame: HTMLIFrameElement) {
  const { sendMessageByScene } = useWidgetIframeStore.getState();
  loaded.set(sceneId, { sceneId, frame, send: sendMessageByScene[sceneId] });
}

export function currentRecordingWidget(load: WidgetLoad) {
  const { readyByScene, sendMessageByScene, activeSceneId } = useWidgetIframeStore.getState();
  return activeSceneId === load.sceneId && loaded.get(load.sceneId) === load &&
    load.frame.isConnected && readyByScene[load.sceneId] && sendMessageByScene[load.sceneId] === load.send &&
    !useSceneRuntimeErrors.getState().errors[load.sceneId]?.length;
}

export async function waitForRecordingWidget(sceneId: string, current: () => boolean) {
  const deadline = performance.now() + 5000;
  while (current() && performance.now() < deadline) {
    const load = loaded.get(sceneId);
    if (load && currentRecordingWidget(load)) return load;
    await new Promise<void>(resolve => setTimeout(resolve, 30));
  }
}

// The isolated widget acknowledges earlier posted messages after two paints.
export function settleRecordingWidget(load: WidgetLoad) {
  const target = load.frame.contentWindow;
  if (!target || !currentRecordingWidget(load)) return Promise.resolve(false);
  const ticket = crypto.randomUUID();
  return new Promise<boolean>(resolve => {
    const finish = (ready: boolean) => {
      clearTimeout(timeout);
      window.removeEventListener('message', receive);
      resolve(ready);
    };
    const receive = (event: MessageEvent) => {
      if (event.source === target && event.origin === 'null' && event.data?.mentoryRecordingPainted === ticket)
        finish(currentRecordingWidget(load));
    };
    const timeout = setTimeout(() => finish(false), 3000);
    window.addEventListener('message', receive);
    target.postMessage({ mentoryRecordingPaint: ticket }, '*');
  });
}
