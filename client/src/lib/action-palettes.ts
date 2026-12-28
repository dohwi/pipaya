import { t, msg } from "./i18n";
import { app } from "./store.svelte";
import { sessionTitle } from "./session-title";
import { openChatSearch } from "./open-chat-search";
import type { PaletteItem, PaletteSpec } from "./store-model";

/** Only send the submitted query to the active server; never broadcast typed drafts to other servers. */
export function searchMessages() {
  const link = app.link;
  if (!link) return;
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
      const current = () => app.palette?.onpick === spec.onpick && app.link === link && !ctrl.signal.aborted;
      const update = (loading: boolean, incomplete = false, more = false) => {
        if (!current()) return;
        app.palette = {...spec, items: [...items], loading, incomplete, more: more ? read : undefined,
          empty: submit ? (incomplete ? msg("아직 일치하는 메시지를 찾지 못했습니다") : msg("검색 결과가 없습니다")) : spec.empty};
      };
      update(submit);
      if (!submit || !current()) return;
      const search = openChatSearch(link.api.scoped(ctrl.signal), link.data.sessions, link.sessionsComplete, query, ctrl.signal, () => link.data.sessions);
      let busy = false;
      async function read() {
        if (!current() || busy) return;
        busy = true;
        if (app.palette?.more) update(true);
        try {
          const result = await search((session, page) => {
            if (!current()) return;
            for (const hit of page) {
              const id = `${session.id}:${hit.seq}`;
              hits.set(id, {id: session.id, seq: hit.seq});
              items.push({id, title: sessionTitle(session.title), sub: hit.snippet, tag: hit.role});
            }
            update(true);
          });
          update(false, result.incomplete, result.more);
        } catch { update(false, true); }
        finally { busy = false; }
      }
      void read();
    },
    cancel: () => controller?.abort(),
  };
  app.palette = spec;
}
