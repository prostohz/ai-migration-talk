import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  CircleAlert,
  FileCode2,
  Folder,
  Layers3,
  Maximize,
  Minus,
  Plus,
  Search,
  X,
} from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  FocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent,
} from "react";
import type { View, ViewerTree } from "./cases.js";
import {
  buildNeighborhood,
  buildOverview,
  findEntries,
  layoutDependencyMap,
} from "./dependency-map.js";
import type { MapNode } from "./dependency-map.js";
import { Inspector, Relations } from "./inspector.js";

const mapLabels = {
  entries: "Весь граф",
  directories: "Обзор по каталогам",
  levels: "Партии по уровням зависимостей",
  neighborhood: "Прямые связи",
};

export function GraphExplorer({
  tree,
  view,
  selectedKey,
  open,
}: {
  tree: ViewerTree;
  view: View;
  selectedKey?: string;
  open: (view: View, key?: string) => void;
}) {
  const [focus, setFocus] = useState(false);
  const [groupId, setGroupId] = useState<string>();
  const [showAllEntries, setShowAllEntries] = useState(view === "files");
  const groupedOverview = useMemo(
    () => buildOverview(tree, view),
    [tree, view],
  );
  const canGroup = groupedOverview.mode !== "entries";
  const showExpandedMap = canGroup && showAllEntries;
  const overview = useMemo(
    () =>
      showExpandedMap
        ? buildOverview(tree, view, { group: false })
        : groupedOverview,
    [groupedOverview, showExpandedMap, tree, view],
  );
  const selected = selectedKey ? tree.entries[selectedKey] : undefined;
  const center =
    selected && (focus || !overview.nodes.some(({ id }) => id === selected.key))
      ? selected
      : undefined;
  const map = useMemo(
    () => (center ? buildNeighborhood(tree, view, center) : overview),
    [center, overview, tree, view],
  );
  const layout = useMemo(() => layoutDependencyMap(map), [map]);
  const group = map.nodes.find((node) => node.id === groupId && node.members);
  const activeId = group?.id ?? selected?.key;
  const groupedByDirectory = map.mode === "directories";

  function follow(targetView: View, key: string) {
    setGroupId(undefined);
    if (targetView === view) setFocus(true);
    open(targetView, key);
  }

  function showOverview(allEntries: boolean) {
    if (!center && allEntries === showAllEntries) return;
    setShowAllEntries(allEntries);
    setFocus(false);
    setGroupId(undefined);
    open(view);
  }

  return (
    <div className={activeId ? "explorer-grid map-explorer" : "map-explorer"}>
      <section className="map-pane" aria-label="Карта зависимостей">
        <div className="search-bar">
          {center && (
            <button
              className="map-back"
              type="button"
              onClick={() => showOverview(showAllEntries)}
            >
              <ArrowLeft size={16} aria-hidden="true" />
              Обзор
            </button>
          )}
          <MapSearch
            tree={tree}
            view={view}
            select={(key) => follow(view, key)}
          />
          {canGroup && !center && (
            <div
              className="layout-toggle map-scope-toggle"
              role="group"
              aria-label={
                view === "files" ? "Вид карты файлов" : "Вид карты партий"
              }
            >
              <button
                type="button"
                aria-pressed={!showAllEntries}
                onClick={() => showOverview(false)}
              >
                {view === "files" ? "По каталогам" : "По уровням"}
              </button>
              <button
                type="button"
                aria-pressed={showAllEntries}
                onClick={() => showOverview(true)}
              >
                {view === "files" ? "Все файлы" : "Все партии"}
              </button>
            </div>
          )}
        </div>
        {map.nodes.length ? (
          <GraphCanvas
            key={center?.key ?? map.mode}
            layout={layout}
            view={view}
            activeId={activeId}
            centerId={center?.key}
            caption={mapLabels[map.mode]}
            groupedByDirectory={groupedByDirectory}
            initialView={
              showExpandedMap && !center
                ? view === "files"
                  ? "entry"
                  : "fit"
                : "default"
            }
            entryPoint={tree.roots[0]}
            select={(node) => {
              if (node.members) {
                setGroupId(node.id);
              } else {
                setGroupId(undefined);
                open(view, node.id);
              }
            }}
          />
        ) : (
          <p className="empty-result">Нет элементов для отображения.</p>
        )}
      </section>
      {group?.members ? (
        <aside className="inspector" aria-label="Подробности">
          <div className="inspector-heading">
            <span className="inspector-icon" aria-hidden="true">
              {groupedByDirectory ? (
                <Folder size={19} />
              ) : (
                <Layers3 size={19} />
              )}
            </span>
            <div className="inspector-title">
              {groupedByDirectory && (
                <span className="section-label">Каталог</span>
              )}
              <h2>{group.label}</h2>
            </div>
          </div>
          <div className="map-members">
            <Relations
              title={view === "files" ? "Файлы" : "Партии"}
              keys={group.members}
              follow={(key) => follow(view, key)}
            />
          </div>
        </aside>
      ) : selected ? (
        <Inspector
          entry={selected}
          view={view}
          follow={follow}
          onFocus={!center ? () => setFocus(true) : undefined}
        />
      ) : null}
    </div>
  );
}

function MapSearch({
  tree,
  view,
  select,
}: {
  tree: ViewerTree;
  view: View;
  select: (key: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [showResults, setShowResults] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const results = showResults && query.trim() ? findEntries(tree, query) : null;
  const resultsId = useId();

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

  function choose(key: string) {
    setQuery("");
    setShowResults(false);
    select(key);
    input.current?.focus();
  }

  return (
    <div
      className="map-search"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setShowResults(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        input.current?.focus();
        setShowResults(false);
      }}
    >
      <div className="search-field">
        <Search size={17} aria-hidden="true" />
        <input
          ref={input}
          type="search"
          aria-label={view === "files" ? "Поиск файла" : "Поиск партии"}
          aria-controls={results ? resultsId : undefined}
          placeholder={
            view === "files" ? "Поиск по файлам" : "Поиск партии или файла"
          }
          value={query}
          onFocus={() => setShowResults(true)}
          onChange={(event) => {
            setQuery(event.target.value);
            setShowResults(true);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && results?.length) {
              event.preventDefault();
              choose(results[0].key);
            }
          }}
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
            <X size={16} aria-hidden="true" />
          </button>
        ) : (
          <kbd>/</kbd>
        )}
      </div>
      {results && (
        <div id={resultsId} className="map-search-results">
          <div role="status">
            {results.length ? `Найдено ${results.length}` : "Совпадений нет"}
          </div>
          <ul>
            {results.slice(0, 8).map(({ key }) => (
              <li key={key}>
                <button type="button" onClick={() => choose(key)}>
                  {key}
                </button>
              </li>
            ))}
          </ul>
          {results.length > 8 && (
            <div>Уточните запрос, чтобы сузить список.</div>
          )}
        </div>
      )}
    </div>
  );
}

interface Camera {
  scale: number;
  x: number;
  y: number;
}

function zoomAt(camera: Camera, scale: number, x = 0, y = 0): Camera {
  if (camera.scale === scale) return camera;
  const ratio = scale / camera.scale;
  return {
    scale,
    x: x + (camera.x - x) * ratio,
    y: y + (camera.y - y) * ratio,
  };
}

const panKeys: Partial<Record<string, [number, number]>> = {
  ArrowLeft: [48, 0],
  ArrowRight: [-48, 0],
  ArrowUp: [0, 48],
  ArrowDown: [0, -48],
};

function GraphCanvas({
  layout,
  view,
  activeId,
  centerId,
  caption,
  groupedByDirectory,
  initialView,
  entryPoint,
  select,
}: {
  layout: ReturnType<typeof layoutDependencyMap>;
  view: View;
  activeId?: string;
  centerId?: string;
  caption: string;
  groupedByDirectory: boolean;
  initialView: "default" | "entry" | "fit";
  entryPoint?: string;
  select: (node: MapNode) => void;
}) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [camera, setCamera] = useState<Camera>();
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; active: boolean }>(
    null,
  );
  const markerId = useId();
  const Direction = layout.vertical ? ArrowDown : ArrowRight;
  const fit = size.width
    ? Math.min(1, size.width / layout.width, size.height / layout.height)
    : 1;
  const minZoom = Math.min(0.2, fit);
  const initialCamera = useMemo(() => {
    const startAtEntry = initialView === "entry";
    const scale =
      initialView === "fit" ? fit : Math.max(fit, startAtEntry ? 0.85 : 0.64);
    const overflowX = Math.max(0, layout.width * scale - size.width);
    const overflowY = Math.max(0, layout.height * scale - size.height);
    if (!startAtEntry) return { scale, x: 0, y: overflowY / 2 };

    const entry = layout.nodes.find(({ id }) => id === entryPoint);
    const offsetX = entry
      ? (entry.x + entry.width / 2) * scale - size.width / 6
      : 0;
    const offsetY = entry
      ? (entry.y + entry.height / 2) * scale - size.height / 3
      : 0;
    return {
      scale,
      x: overflowX / 2 - Math.min(overflowX, Math.max(0, offsetX)),
      y: overflowY / 2 - Math.min(overflowY, Math.max(0, offsetY)),
    };
  }, [entryPoint, fit, initialView, layout, size]);
  const { scale, x, y } = camera ?? initialCamera;
  const left = (size.width - layout.width * scale) / 2 + x;
  const top = (size.height - layout.height * scale) / 2 + y;
  const adjacent = new Set<string>();
  for (const { source, target } of layout.edges) {
    if (source === activeId) adjacent.add(target);
    if (target === activeId) adjacent.add(source);
  }

  useLayoutEffect(() => {
    const element = viewport.current!;
    const measure = () =>
      setSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const element = viewport.current!;
    function zoomWithWheel(event: WheelEvent) {
      if (!event.deltaY) return;
      if (event.cancelable) event.preventDefault();
      const bounds = element.getBoundingClientRect();
      const x = event.clientX - bounds.left - bounds.width / 2;
      const y = event.clientY - bounds.top - bounds.height / 2;
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? bounds.height
            : 1;
      const factor = Math.exp(-event.deltaY * unit * 0.002);
      setCamera((previous) => {
        const camera = previous ?? initialCamera;
        return zoomAt(
          camera,
          Math.max(minZoom, Math.min(2, camera.scale * factor)),
          x,
          y,
        );
      });
    }
    element.addEventListener("wheel", zoomWithWheel, { passive: false });
    return () => element.removeEventListener("wheel", zoomWithWheel);
  }, [initialCamera, minZoom]);

  function panBy(dx: number, dy: number) {
    setCamera((previous) => {
      const camera = previous ?? initialCamera;
      return { ...camera, x: camera.x + dx, y: camera.y + dy };
    });
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary) return;
    drag.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      active: false,
    };
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const gesture = drag.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    const dx = event.clientX - gesture.x;
    const dy = event.clientY - gesture.y;
    if (!gesture.active) {
      if (Math.hypot(dx, dy) < 4) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.dataset.dragging = "true";
      gesture.active = true;
    }
    gesture.x = event.clientX;
    gesture.y = event.clientY;
    panBy(dx, dy);
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    delete event.currentTarget.dataset.dragging;
  }

  function panWithKeyboard(event: ReactKeyboardEvent<HTMLDivElement>) {
    const step = panKeys[event.key];
    if (!step || event.target !== event.currentTarget) return;
    event.preventDefault();
    panBy(...step);
  }

  function revealFocusedNode(event: FocusEvent<HTMLDivElement>) {
    const target = event.target;
    if (!target.matches(".map-node:focus-visible")) return;
    const node = target.getBoundingClientRect();
    const bounds = event.currentTarget.getBoundingClientRect();
    const dx =
      node.left < bounds.left
        ? bounds.left - node.left + 8
        : Math.min(0, bounds.right - node.right - 8);
    const dy =
      node.top < bounds.top
        ? bounds.top - node.top + 8
        : Math.min(0, bounds.bottom - node.bottom - 8);
    if (dx || dy) panBy(dx, dy);
  }

  return (
    <div className="map-canvas">
      <div className="map-legend">
        <div className="map-caption">
          <span>{caption}</span>
          <span className="map-direction">
            <Direction size={15} aria-hidden="true" />К зависимости
          </span>
          <span className="map-gesture-hint">
            Перетаскивание мышью · Масштаб колесом
          </span>
        </div>
        <div className="map-zoom" role="group" aria-label="Масштаб карты">
          <button
            type="button"
            aria-label="Уменьшить масштаб"
            title="Уменьшить масштаб"
            disabled={scale <= minZoom}
            onClick={() =>
              setCamera(
                zoomAt(
                  camera ?? initialCamera,
                  Math.max(minZoom, scale / 1.25),
                ),
              )
            }
          >
            <Minus size={16} aria-hidden="true" />
          </button>
          <output aria-label="Текущий масштаб">
            {Math.round(scale * 100)}%
          </output>
          <button
            type="button"
            aria-label="Увеличить масштаб"
            title="Увеличить масштаб"
            disabled={scale >= 2}
            onClick={() =>
              setCamera(
                zoomAt(camera ?? initialCamera, Math.min(2, scale * 1.25)),
              )
            }
          >
            <Plus size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Вписать граф"
            title="Вписать граф"
            onClick={() => setCamera({ scale: fit, x: 0, y: 0 })}
          >
            <Maximize size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div
        className="map-viewport"
        ref={viewport}
        tabIndex={0}
        aria-label="Карта графа. Перетаскивайте мышью, масштабируйте колесом."
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={(event) => {
          if (!drag.current?.active) endDrag(event);
        }}
        onLostPointerCapture={endDrag}
        onKeyDown={panWithKeyboard}
        onFocusCapture={revealFocusedNode}
      >
        <div
          className="map-drawing"
          style={{
            transform: `translate(${left}px, ${top}px) scale(${scale})`,
          }}
        >
          <svg
            className="map-edges"
            width={layout.width}
            height={layout.height}
            aria-hidden="true"
          >
            <defs>
              <marker
                id={markerId}
                viewBox="0 0 8 8"
                refX="8"
                refY="4"
                markerWidth="8"
                markerHeight="8"
                markerUnits="userSpaceOnUse"
                orient="auto"
              >
                <path d="M0 0 L8 4 L0 8 Z" fill="context-stroke" />
              </marker>
            </defs>
            {layout.edges.map(({ source, target, points, count }) => (
              <polyline
                key={JSON.stringify([source, target])}
                data-relation={
                  source === activeId
                    ? "outgoing"
                    : target === activeId
                      ? "incoming"
                      : activeId
                        ? "dim"
                        : undefined
                }
                points={points.map(({ x, y }) => `${x},${y}`).join(" ")}
                strokeWidth={1.4 + Math.min(2, Math.log2(count) / 2)}
                markerEnd={`url(#${markerId})`}
              >
                {count > 1 && <title>Связей {count}</title>}
              </polyline>
            ))}
          </svg>
          {layout.nodes.map((node) => {
            const { id, label, detail, members, x, y, width, height } = node;
            const name = members ? `${label} · ${detail}` : id;
            const description = node.oversized
              ? `${name} · Превышен лимит`
              : name;
            const Icon = node.oversized
              ? CircleAlert
              : members
                ? groupedByDirectory
                  ? Folder
                  : Layers3
                : view === "files"
                  ? FileCode2
                  : Layers3;
            return (
              <button
                key={id}
                type="button"
                className="map-node"
                data-oversized={node.oversized || undefined}
                style={{ left: x, top: y, width, height }}
                data-group={!!members}
                data-center={id === centerId}
                data-muted={!!activeId && activeId !== id && !adjacent.has(id)}
                aria-pressed={id === activeId}
                aria-label={description}
                title={description}
                onClick={() => select(node)}
              >
                <Icon size={16} aria-hidden="true" />
                <span>
                  <strong>{label}</strong>
                  <small>{detail}</small>
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
