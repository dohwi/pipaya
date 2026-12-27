import { t, msg } from "./i18n";
import { app } from "./store.svelte";
import { sessionTitle } from "./session-title";
import type { PaletteItem, PaletteSpec } from "./store-model";

/** Only send the submitted query to the active server; never broadcast typed drafts to other servers. */
export function searchMessages() {
  const link = app.link;
  if (!link) return;
  const targets = [...link.data.sessions].sort((a,b) => b.updatedAt - a.updatedAt);
  const items: PaletteItem[] = [];
  const hits = new Map<string, { id: string; seq: number }>();
  let controller: AbortController | undefined;
  const spec: PaletteSpec = {
    title: t("열린 대화 내용 검색") + " · " + (app.servers.find(s => s.id === link.id)?.name ?? link.id),
    closeShortcut: "searchMessages", items, empty: msg("검색어를 입력하고 Enter를 누르세요"),
    onpick: item => {
      const hit = hits.get(item.id);
      if (hit) return app.jumpToMessage(link.id, hit.id, {seq: hit.seq});
    },
    onquery(query, submit) {
      controller?.abort();
      items.length = 0;
      hits.clear();
      const ctrl = controller = new AbortController();
      let incomplete = false;
      const update = (loading: boolean) => {
        if (app.palette?.onpick !== spec.onpick || ctrl.signal.aborted) return;
        app.palette = {...spec, items: [...items], loading, incomplete,
          empty: submit ? msg("검색 결과가 없습니다") : spec.empty};
      };
      update(submit);
      if (!submit) return;
      const pending = [...targets];
      async function worker() {
        while (pending.length && items.length < 200 && !ctrl.signal.aborted) {
          const session = pending.shift()!;
          try {
            const page = await link!.api.searchTranscript(session.id, query, undefined, undefined, ctrl.signal);
            if (ctrl.signal.aborted) return;
            for (const hit of page.hits) {
              if (items.length >= 200) break;
              const id = `${session.id}:${hit.seq}`;
              hits.set(id, {id: session.id, seq: hit.seq});
              items.push({id, title: sessionTitle(session.title), sub: hit.snippet, tag: hit.role});
            }
            if (page.hits.length) update(true);
          } catch { incomplete = true; }
        }
      }
      void Promise.all([worker(), worker()]).then(() => update(false));
    },
    cancel: () => controller?.abort(),
  };
  app.palette = spec;
}
