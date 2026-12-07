import { useEffect, useMemo, useRef } from "react";
import { Button, Stack, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { getHTMLFromFragment, getSchema } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import { yXmlFragmentToProseMirrorRootNode } from "@tiptap/y-tiptap";
import { saveAs } from "file-saver";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import * as Y from "yjs";
import {
  htmlToMarkdown,
  installPageChildOrder,
  withoutTemplatePlaceholders,
} from "@docmost/editor-ext";
import { mainExtensions } from "@/features/editor/extensions/extensions";
import type { IPage } from "@/features/page/types/page.types.ts";
import { registerOpenPageDrafts } from "./open-page-registry";

type RefusableDoc = {
  ydoc: Y.Doc;
  cache?: { hasPending: boolean; resumeDrafts?: () => Promise<void> };
  discardRejectedChanges: (forgetPage?: boolean) => boolean;
};

let schema: Schema | undefined;

export function refusedEditsMarkdown(update: Uint8Array, title: string) {
  schema ??= getSchema(mainExtensions);
  const doc = new Y.Doc();
  try {
    // The page's own table/footnote ordering must apply, as in the editor.
    installPageChildOrder(doc);
    Y.applyUpdate(doc, update);
    const root = yXmlFragmentToProseMirrorRootNode(
      doc.getXmlFragment("default"),
      schema,
    );
    const html = getHTMLFromFragment(
      withoutTemplatePlaceholders(root.content),
      schema,
    );
    return `${title ? `# ${title}\n\n` : ""}${htmlToMarkdown(html)}`;
  } finally {
    doc.destroy();
  }
}

export function refusedEditsFileName(title: string, pageId: string) {
  const base = title
    .replace(/[\\/:*?"<>|\u0000-\u001f\s]+/g, " ")
    .trim()
    .slice(0, 100);
  return `${base || pageId}.md`;
}

function pageTitle(queryClient: QueryClient, pageId: string) {
  return (
    queryClient
      .getQueriesData<IPage>({ queryKey: ["pages"] })
      .map(([, page]) => page)
      .find((page) => page?.id === pageId)?.title ?? ""
  );
}

function showRefusedEditsNotice(
  t: TFunction,
  pageId: string,
  title: string,
  update: Uint8Array,
) {
  const download = () => {
    try {
      saveAs(
        new Blob([refusedEditsMarkdown(update, title)], {
          type: "text/markdown;charset=utf-8",
        }),
        refusedEditsFileName(title, pageId),
      );
    } catch (error) {
      console.error(error);
      notifications.show({
        color: "red",
        message: t("Could not prepare the download of your version."),
      });
    }
  };
  const id = `refused-edits-${pageId}`;
  // show() ignores an id that is already displayed, which would keep offering
  // the previous snapshot.
  notifications.hide(id);
  notifications.show({
    id,
    color: "red",
    autoClose: false,
    title: t("Changes not accepted"),
    message: (
      <Stack gap="xs" align="flex-start">
        <Text size="sm">
          {t(
            "The server did not accept your recent changes to {{title}}. Download your version to keep a copy.",
            { title: title || t("this page") },
          )}
        </Text>
        <Button size="xs" variant="light" onClick={download}>
          {t("Download my version")}
        </Button>
      </Stack>
    ),
  });
}

/**
 * Upstream rolls refused edits out of the editor without telling the user.
 * Returns `localDoc` with `discardRejectedChanges` wrapped so that, when the
 * discard drops pending edits, the user is offered a Markdown download of the
 * document as it stood just before the rollback. Markdown is lossy for rich
 * nodes such as diagrams and embeds.
 */
export function useRefusedEditsNotice<T extends RefusableDoc | null>(
  localDoc: T,
  pageId: string,
): T {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  // Upstream may clear the page query just before discarding, so remember the
  // last title seen for this page.
  const title = pageTitle(queryClient, pageId);
  const context = useRef({ t, pageId, title });
  context.current = {
    t,
    pageId,
    title:
      title || (context.current.pageId === pageId ? context.current.title : ""),
  };

  // Background sync hands this cache the drafts it held while the page opened.
  const cache = localDoc?.cache;
  useEffect(() => {
    if (!cache?.resumeDrafts) return;
    return registerOpenPageDrafts(pageId, {
      resumeDrafts: () => cache.resumeDrafts!(),
    });
  }, [cache, pageId]);

  return useMemo(() => {
    if (!localDoc) return localDoc;
    const discard = localDoc.discardRejectedChanges;
    return {
      ...localDoc,
      discardRejectedChanges: (...args: Parameters<typeof discard>) => {
        let snapshot: Uint8Array | undefined;
        try {
          if (localDoc.cache?.hasPending)
            snapshot = Y.encodeStateAsUpdate(localDoc.ydoc);
        } catch (error) {
          console.error(error);
        }
        const discarded = discard(...args);
        // The caller's own refusal handling runs after this returns.
        if (discarded && snapshot) {
          try {
            const { t, pageId, title } = context.current;
            showRefusedEditsNotice(t, pageId, title, snapshot);
          } catch (error) {
            console.error(error);
          }
        }
        return discarded;
      },
    };
  }, [localDoc]);
}
