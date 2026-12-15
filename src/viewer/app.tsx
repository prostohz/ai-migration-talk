import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Expand,
  FileCode2,
  GitFork,
  Layers3,
  ListTree,
  Network,
  PanelRight,
  Search,
  Shrink,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { View, ViewerCase, ViewerEntry, ViewerTree } from "./cases.js";
import { findEntries } from "./dependency-map.js";
import { GraphExplorer } from "./graph-explorer.js";
import { Inspector } from "./inspector.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./tabs.js";

const number = new Intl.NumberFormat("ru-RU");
const count = (tree: ViewerTree) => Object.keys(tree.entries).length;
const views = ["files", "batches"] as const;
type Layout = "map" | "tree";

export function App({ cases }: { cases: ViewerCase[] }) {
  const params = new URLSearchParams(window.location.search);
  const [caseId, setCaseId] = useState(
    () => cases.find(({ id }) => id === params.get("case"))?.id ?? "axios",
  );
  const [view, setView] = useState<View>(() =>
    params.get("view") === "batches" ? "batches" : "files",
  );
  const [layout, setLayout] = useState<Layout>(() =>
    params.get("layout") === "tree" ? "tree" : "map",
  );
  const [showInspector, setShowInspector] = useState(true);
  const current = cases.find(({ id }) => id === caseId) ?? cases[0];

  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.set("case", current.id);
    url.searchParams.set("view", view);
    if (layout === "tree") url.searchParams.set("layout", layout);
    else url.searchParams.delete("layout");
    window.history.replaceState(null, "", url);
  }, [current.id, layout, view]);

  return (
    <>
      <header className="masthead">
        <div className="masthead-inner">
          <div className="brand">
            <span className="brand-mark">
              <GitFork size={19} aria-hidden="true" />
            </span>
            Визуализатор миграции
          </div>
          {cases.length > 1 && (
            <nav className="layout-toggle case-nav" aria-label="Кейсы">
              {cases.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-current={item.id === current.id ? "true" : undefined}
                  onClick={() => setCaseId(item.id)}
                >
                  {item.name}
                  <span>{number.format(item.lines)} строк</span>
                </button>
              ))}
            </nav>
          )}
        </div>
      </header>
      <main className="workspace" aria-labelledby="case-title">
        <div className="case-summary">
          <div className="case-title">
            <h1 id="case-title">{current.name}</h1>
            <span className="version">v{current.version}</span>
          </div>
          <div className="case-scope">
            Исходники <code>{current.scope}</code>
          </div>
        </div>
        <dl className="metrics">
          <Metric label="Строк JavaScript" value={current.lines} />
          <Metric label="Файлов" value={count(current.files)} />
          <Metric label="Партий" value={count(current.batches)} />
          <Metric
            label="Лимит строк для партий из 2+ файлов"
            value={current.maxLines}
          />
        </dl>
        <CaseWorkspace
          key={current.id}
          data={current}
          view={view}
          layout={layout}
          showInspector={showInspector}
          onInspectorToggle={() => setShowInspector((visible) => !visible)}
          onViewChange={setView}
          onLayoutChange={setLayout}
        />
        <ImportIssues data={current} />
      </main>
    </>
  );
}

function Metric({ label, value }: { label: string; value: number }) {
  return (
    <div className="metric">
      <dt>{label}</dt>
      <dd>{number.format(value)}</dd>
    </div>
  );
}

function CaseWorkspace({
  data,
  view,
  layout,
  showInspector,
  onInspectorToggle,
  onViewChange,
  onLayoutChange,
}: {
  data: ViewerCase;
  view: View;
  layout: Layout;
  showInspector: boolean;
  onInspectorToggle: () => void;
  onViewChange: (view: View) => void;
  onLayoutChange: (layout: Layout) => void;
}) {
  const [selected, setSelected] = useState<Partial<Record<View, string>>>({});
  const oversized = Object.values(data.batches.entries).filter(
    (batch) => batch.oversized,
  );
  const [fullscreen, setFullscreen] = useState<"native" | "window">();
  const explorer = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = explorer.current;
    if (!element) return;
    function syncFullscreen() {
      setFullscreen((previous) =>
        document.fullscreenElement === element
          ? "native"
          : previous === "window"
            ? "window"
            : undefined,
      );
    }
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () =>
      document.removeEventListener("fullscreenchange", syncFullscreen);
  }, []);

  const closeFullscreen = useCallback(() => {
    if (explorer.current && document.fullscreenElement === explorer.current) {
      void document.exitFullscreen().catch(() => {});
    } else {
      setFullscreen(undefined);
    }
  }, []);

  useEffect(() => {
    if (!fullscreen) return;
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") closeFullscreen();
    }
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [closeFullscreen, fullscreen]);

  async function toggleFullscreen() {
    const element = explorer.current;
    if (!element) return;
    if (fullscreen || document.fullscreenElement === element) {
      closeFullscreen();
      return;
    }

    try {
      await element.requestFullscreen();
    } catch {
      setFullscreen("window");
    }
  }

  function open(targetView: View, key?: string) {
    setSelected((old) => ({ ...old, [targetView]: key }));
    onViewChange(targetView);
  }

  return (
    <Tabs
      ref={explorer}
      className="explorer"
      data-expanded={fullscreen === "window" || undefined}
      data-inspector-hidden={!showInspector || undefined}
      value={view}
      onValueChange={(value) =>
        onViewChange(value === "batches" ? "batches" : "files")
      }
    >
      <div className="explorer-header">
        <TabsList aria-label="Узлы графа">
          <TabsTrigger value="files">
            <FileCode2 size={17} aria-hidden="true" />
            Файлы<span>{count(data.files)}</span>
          </TabsTrigger>
          <TabsTrigger value="batches">
            <Layers3 size={17} aria-hidden="true" />
            Партии<span>{count(data.batches)}</span>
          </TabsTrigger>
        </TabsList>
        <div className="explorer-actions">
          <div
            className="layout-toggle"
            role="group"
            aria-label="Представление графа"
          >
            {(
              [
                ["map", "Карта", Network],
                ["tree", "Дерево", ListTree],
              ] as const
            ).map(([value, label, Icon]) => (
              <button
                key={value}
                type="button"
                aria-label={label}
                aria-pressed={layout === value}
                title={label}
                onClick={() => onLayoutChange(value)}
              >
                <Icon size={16} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
          </div>
          <button
            className="explorer-action"
            type="button"
            aria-pressed={showInspector}
            title={
              showInspector ? "Скрыть подробности" : "Показать подробности"
            }
            onClick={onInspectorToggle}
          >
            <PanelRight size={16} aria-hidden="true" />
            Подробности
          </button>
          {(layout === "map" || fullscreen) && (
            <button
              className="explorer-action"
              type="button"
              onClick={toggleFullscreen}
              aria-label={
                fullscreen ? "Выйти из полноэкранного режима" : undefined
              }
              title={
                fullscreen ? "Выйти из полноэкранного режима (Esc)" : undefined
              }
            >
              {fullscreen ? (
                <Shrink size={16} aria-hidden="true" />
              ) : (
                <Expand size={16} aria-hidden="true" />
              )}
              {fullscreen ? "Свернуть" : "На весь экран"}
            </button>
          )}
        </div>
      </div>
      {view === "batches" && oversized.length > 0 && (
        <details className="batch-warning">
          <summary>Партий сверх лимита — {oversized.length}</summary>
          <ul>
            {oversized.map((batch) => (
              <li key={batch.key}>
                <code>{batch.key}</code> · {batch.files?.join(", ")} ·{" "}
                {number.format(batch.lines)} строк
              </li>
            ))}
          </ul>
        </details>
      )}
      {views.map((mode) => (
        <TabsContent key={mode} value={mode}>
          {layout === "tree" ? (
            <TreeExplorer
              tree={data[mode]}
              view={mode}
              selectedKey={selected[mode]}
              open={open}
            />
          ) : (
            <GraphExplorer
              tree={data[mode]}
              view={mode}
              selectedKey={selected[mode]}
              open={open}
            />
          )}
        </TabsContent>
      ))}
    </Tabs>
  );
}

function TreeExplorer({
  tree,
  view,
  selectedKey,
  open,
}: {
  tree: ViewerTree;
  view: View;
  selectedKey?: string;
  open: (view: View, key: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const input = useRef<HTMLInputElement>(null);
  const treeScroll = useRef<HTMLDivElement>(null);
  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  const isFile = view === "files";
  const active = tree.entries[selectedKey ?? tree.roots[0]];
  const rows = useMemo(
    () => visibleRows(tree, collapsed, query),
    [tree, collapsed, query],
  );
  const filtered = query.trim().length > 0;

  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (
        event.key === "/" &&
        !(
          event.target instanceof HTMLElement &&
          event.target.matches("input, textarea, [contenteditable]")
        )
      ) {
        event.preventDefault();
        input.current?.focus();
      }
    }
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, []);

  useEffect(() => {
    const row = selectedKey ? rowButtons.current.get(selectedKey) : undefined;
    const viewport = treeScroll.current;
    if (!row || !viewport) return;
    const bounds = row.getBoundingClientRect();
    const visible = viewport.getBoundingClientRect();
    if (bounds.top < visible.top)
      viewport.scrollTop += bounds.top - visible.top;
    else if (bounds.bottom > visible.bottom)
      viewport.scrollTop += bounds.bottom - visible.bottom;
  }, [selectedKey, rows]);

  function toggle(key: string) {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function follow(target: View, key: string) {
    if (target === view) {
      setQuery("");
      setCollapsed(new Set());
    }
    open(target, key);
  }

  return (
    <div className="explorer-grid">
      <section
        className="tree-pane"
        aria-label={isFile ? "Дерево файлов" : "Дерево партий"}
      >
        <div className="search-bar">
          <div className="search-field">
            <Search size={17} aria-hidden="true" />
            <input
              ref={input}
              type="search"
              aria-label={isFile ? "Поиск файла" : "Поиск партии"}
              placeholder={
                isFile ? "Поиск по файлам" : "Поиск партии или файла"
              }
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query ? (
              <button
                type="button"
                className="clear-search"
                aria-label="Очистить поиск"
                onClick={() => {
                  setQuery("");
                  input.current?.focus();
                }}
              >
                <X size={16} />
              </button>
            ) : (
              <kbd>/</kbd>
            )}
          </div>
          {filtered && (
            <span className="search-count" role="status">
              Найдено {rows.length}
            </span>
          )}
        </div>
        <div
          className={`tree-columns ${isFile ? "file-columns" : "batch-columns"}`}
        >
          <span>{isFile ? "Файл" : "Партия"}</span>
          <span>{isFile ? "Строки" : "Файлы"}</span>
          <span>{isFile ? "Партия" : "Строки"}</span>
        </div>
        <div className="tree-scroll" ref={treeScroll}>
          {rows.length === 0 && (
            <p className="empty-result">
              {filtered
                ? "Совпадений нет. Попробуйте другой запрос."
                : "Нет элементов для отображения."}
            </p>
          )}
          {rows.map(({ entry, depth }) => (
            <div
              className={`tree-row ${isFile ? "file-columns" : "batch-columns"}`}
              data-selected={active?.key === entry.key}
              key={entry.key}
            >
              <div
                className="row-name"
                style={
                  {
                    "--depth": Math.min(depth, 12),
                  } as CSSProperties
                }
              >
                {entry.children.length > 0 && !filtered ? (
                  <button
                    type="button"
                    className="branch-toggle"
                    aria-label={`${collapsed.has(entry.key) ? "Развернуть" : "Свернуть"} ${entry.key}`}
                    aria-expanded={!collapsed.has(entry.key)}
                    onClick={() => toggle(entry.key)}
                  >
                    {collapsed.has(entry.key) ? (
                      <ChevronRight size={16} />
                    ) : (
                      <ChevronDown size={16} />
                    )}
                  </button>
                ) : (
                  <span className="branch-space" aria-hidden="true" />
                )}
                <button
                  type="button"
                  className="node-label"
                  title={
                    entry.oversized
                      ? `${entry.key} · Превышен лимит`
                      : entry.key
                  }
                  aria-label={
                    entry.oversized
                      ? `${entry.key} · Превышен лимит`
                      : undefined
                  }
                  aria-pressed={active?.key === entry.key}
                  onClick={() => open(view, entry.key)}
                  ref={(element) => {
                    if (element) rowButtons.current.set(entry.key, element);
                    else rowButtons.current.delete(entry.key);
                  }}
                >
                  {entry.oversized ? (
                    <CircleAlert
                      className="limit-icon"
                      size={15}
                      aria-hidden="true"
                    />
                  ) : isFile ? (
                    <FileCode2 size={15} aria-hidden="true" />
                  ) : (
                    <Layers3 size={15} aria-hidden="true" />
                  )}
                  <span>{entry.key}</span>
                </button>
              </div>
              <span className="row-number">
                {number.format(
                  isFile ? entry.lines : (entry.files?.length ?? 0),
                )}
              </span>
              {isFile ? (
                <span className="row-batch">{entry.batch ?? "—"}</span>
              ) : (
                <span className="row-number">{number.format(entry.lines)}</span>
              )}
            </div>
          ))}
        </div>
      </section>
      <Inspector entry={active} view={view} follow={follow} />
    </div>
  );
}

const issueReasons = {
  computed: "Вычисляемый путь",
  unresolved: "Путь не разрешён",
  "outside-scope": "За пределами выборки",
};

function ImportIssues({ data }: { data: ViewerCase }) {
  if (data.issues.length === 0) return null;
  return (
    <details className="import-issues">
      <summary>
        <CircleAlert size={16} aria-hidden="true" />
        <span>Импорты вне графа</span>
        <span className="issue-count">{data.issues.length}</span>
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      <ul>
        {data.issues.map((issue, index) => (
          <li key={index}>
            <code>
              {issue.importer}:{issue.line}
            </code>
            <code>{issue.specifier}</code>
            <span>{issueReasons[issue.reason]}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function visibleRows(
  tree: ViewerTree,
  collapsed: ReadonlySet<string>,
  query: string,
): { entry: ViewerEntry; depth: number }[] {
  if (query.trim())
    return findEntries(tree, query).map((entry) => ({ entry, depth: 0 }));

  const rows: { entry: ViewerEntry; depth: number }[] = [];
  const pending = tree.roots.map((key) => ({ key, depth: 0 })).reverse();
  while (pending.length) {
    const { key, depth } = pending[pending.length - 1];
    pending.pop();
    const entry = tree.entries[key];
    rows.push({ entry, depth });
    if (!collapsed.has(key))
      for (const child of [...entry.children].reverse())
        pending.push({ key: child, depth: depth + 1 });
  }
  return rows;
}
