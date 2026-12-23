/** At most this many unmarked lines that showed and went again are kept, the newest. */
export const passedUnmarkedLimit = 3;

/** The longest such line kept: a longer one is no short message, and is dropped whole. */
export const passedUnmarkedTextLimit = 200;

/** What page code takes for an alert, a notice and text a person sees, and its limits. */
export interface PassingTextRules {
  /** The selector of an element that marks itself as an alert, as `pageControls` reads them. */
  readonly alerts: string;
  /** Whether a person sees the element (`seenByPerson`). */
  readonly seen: (element: Element) => boolean;
  /** Whether the element is styled as a success or a notice (`styledAsNotice`). */
  readonly notice: (element: Element) => boolean;
  readonly textLimit: number;
  readonly lineLimit: number;
  /** When the watch stops by itself, should the host's call end without `end`. */
  readonly lifeMs: number;
  /** The most changes heard before the watch stops hearing more, and elements kept to look at. */
  readonly changesLimit?: number;
  readonly keptLimit?: number;
  /** The most of the elements added to one parent that are kept. */
  readonly keptPerParent?: number;
  /** The most text nodes one look reads, and the longest it goes on before it leaves the rest. */
  readonly nodesPerLook?: number;
  readonly lookMs?: number;
}

/** A page's watch of its passing text, which lives in the page and is reached by a handle. */
export interface PassingText {
  /** Reads the elements that changed since the last look. */
  readonly look: () => void;
  /** Stops the watch and returns the lines that showed and are gone, as rendered, oldest first. */
  readonly end: () => string[];
}

/**
 * Page code: watches one document for short text that shows after now and goes again though nothing
 * marks it as an alert, as a message drawn in a layer over the page with no role. Such text may say
 * anything, "Saved" or "Welcome back" as well as an error, so it says nothing of how the submit went.
 *
 * A line counts only when a person saw it, the page didn't show those words before, and it sat in a
 * layer of its own, a fixed or absolutely positioned element that holds no field, or in the form of
 * `submit`, outside its controls. Text inside a button counts only in such a layer, as a message that
 * is dismissed by a click on it. None counts that is marked as an alert, which `pageControls` reads,
 * is styled as a success or a notice, is an option of a list, or is longer than `textLimit`.
 *
 * It must cost little on any page: the observer only notes which elements changed, at most
 * `keptLimit` of them and `keptPerParent` of one parent's, and stops after `changesLimit` changes; styles and layout are read in a look
 * alone, of at most `nodesPerLook` texts, which starts no new one after `lookMs`. A limit reached
 * leaves a line out and never names a wrong one. Open shadow roots aren't watched.
 *
 * Lines come back as the page has them, never collapsed or cut, so the host screens a typed value
 * echoed in one whole; they are compared in single spaces only here.
 *
 * It is self-contained: `autofill-page-code.ts` embeds this same function.
 */
export const watchPassingText = (
  submit: Element | null,
  {
    alerts,
    seen,
    notice,
    textLimit,
    lineLimit,
    lifeMs,
    changesLimit = 20_000,
    keptLimit = 300,
    keptPerParent = 10,
    nodesPerLook = 500,
    lookMs = 5,
  }: PassingTextRules,
): PassingText => {
  const fields = "input, select, textarea";
  const controls = `button, a[href], ${fields}, [role~="button"], [role~="link"]`;
  const options =
    'select, datalist, [role~="listbox"], [role~="option"], [role~="menu"], [role~="menuitem"], script, style, noscript, template';
  const spaced = (text: string) => text.replace(/\s+/g, " ").trim();
  const pageText = () => spaced((document.body as HTMLElement | null)?.innerText ?? "");
  const holdsField = (element: Element) =>
    element.matches(fields) || element.querySelector(fields) !== null;

  let form: Element | null = submit?.closest("form") ?? null;
  for (let outer = submit; form === null && outer !== null; outer = outer.parentElement)
    if (outer !== submit && outer.querySelector(fields) !== null) form = outer;

  const before = pageText();
  /** Each line found, by its words in single spaces, with its text as rendered and its element. */
  const found = new Map<string, { readonly text: string; readonly element: HTMLElement }>();
  /** The changed nodes to look at, oldest first, with how many looks saw nothing shown there. */
  const changed = new Map<Node, number>();
  const keepNewest = (kept: Map<unknown, unknown>, limit: number) => {
    const oldest = kept.keys().next();
    if (kept.size > limit && !oldest.done) kept.delete(oldest.value);
  };
  const note = (node: Node) => {
    changed.delete(node);
    changed.set(node, 0);
    keepNewest(changed, keptLimit);
  };
  /** The newest nodes added to each parent, so a list redrawn over and over crowds out no message. */
  const added = new WeakMap<Node, Node[]>();
  const noteAdded = (parent: Node, nodes: NodeList) => {
    const kept = added.get(parent) ?? [];
    added.set(parent, kept);
    for (let at = Math.max(0, nodes.length - keptPerParent); at < nodes.length; at++) {
      const node = nodes[at];
      if (node === undefined) continue;
      note(node);
      kept.push(node);
      const oldest = kept.length > keptPerParent ? kept.shift() : undefined;
      if (oldest !== undefined && !kept.includes(oldest)) changed.delete(oldest);
    }
  };
  let heard = 0;
  const observer = new MutationObserver((records) => {
    for (const { type, target, addedNodes } of records) {
      if (type === "childList") noteAdded(target, addedNodes);
      else note(target);
      heard += Math.max(1, Math.min(addedNodes.length, keptPerParent));
      if (heard > changesLimit) return observer.disconnect();
    }
  });
  observer.observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class", "style", "hidden", "open"],
  });
  const expiry = setTimeout(() => observer.disconnect(), lifeMs);

  /** The element whose own words `text` is part of: its nearest one that isn't inline. */
  const blockOf = (text: Node) => {
    let element = text.parentElement;
    while (element?.parentElement && ["inline", "contents"].includes(getComputedStyle(element).display))
      element = element.parentElement;
    return element;
  };
  /** Whether `block` sits in a layer of its own or in the submitted form, outside its controls. */
  const placed = (block: Element) => {
    for (let element: Element | null = block; element !== null; element = element.parentElement) {
      if (element === document.body || element === document.documentElement) break;
      if (notice(element)) return false;
      if (["fixed", "absolute"].includes(getComputedStyle(element).position) && !holdsField(element))
        return true;
      if (element === form) break;
    }
    return form !== null && form.contains(block) && block.closest(controls) === null;
  };
  const marked = (block: Element) => {
    for (let mark = block.closest(alerts); mark !== null; mark = mark.parentElement?.closest(alerts) ?? null)
      if (!holdsField(mark)) return true;
    return false;
  };
  /** Notes the line `block` shows, if it counts, and returns whether it may yet: it is hidden. */
  const mayShowLater = (block: HTMLElement) => {
    if (block.textContent.length > textLimit * 5) return false;
    if (block.closest(options) !== null || holdsField(block) || marked(block)) return false;
    if (!seen(block)) return true;
    const text = block.innerText;
    const line = spaced(text);
    if (line === "" || line.length > textLimit || before.includes(line) || found.has(line)) return false;
    if (placed(block)) found.set(line, { text, element: block });
    keepNewest(found, lineLimit * 4);
    return false;
  };

  /** Whether `line` shows nowhere on the page, whose text is `now`, any more: not in `element`, nor elsewhere. */
  const gone = (line: string, element: HTMLElement, now: string) => {
    const same = element.isConnected && spaced(element.innerText) === line;
    if (same && seen(element)) return false;
    // A page's text holds the words of a transparent element, or one off the page, that no person sees.
    const own = same && element.checkVisibility({ visibilityProperty: true }) ? 1 : 0;
    return now.split(line).length - 1 <= own;
  };

  return {
    look: () => {
      const until = performance.now() + lookMs;
      const hiddenBlocks = new Map<Element, boolean>();
      let nodes = 0;
      // The newest first, so a limit reached leaves out the oldest.
      for (const [node, looks] of [...changed].reverse()) {
        if (nodes >= nodesPerLook || performance.now() > until) return;
        changed.delete(node);
        if (!node.isConnected) continue;
        const texts = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        let hidden = false;
        for (
          let text: Node | null = node instanceof Text ? node : texts.nextNode();
          text !== null && nodes < nodesPerLook && performance.now() <= until;
          text = texts.nextNode()
        ) {
          nodes += 1;
          if ((text.nodeValue ?? "").trim() === "") continue;
          const block = blockOf(text);
          if (!(block instanceof HTMLElement)) continue;
          const later = hiddenBlocks.get(block) ?? mayShowLater(block);
          hiddenBlocks.set(block, later);
          hidden ||= later;
        }
        // A message that fades in shows with no further change: it is looked at for two more seconds.
        if (hidden && looks < 8) changed.set(node, looks + 1);
      }
    },
    end: () => {
      observer.disconnect();
      clearTimeout(expiry);
      if (found.size === 0) return [];
      const now = pageText();
      return [...found]
        .filter(([line, { element }]) => gone(line, element, now))
        .map(([, { text }]) => text)
        .slice(-lineLimit);
    },
  };
};
