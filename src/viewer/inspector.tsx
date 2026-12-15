import { ArrowRight, FileCode2, Focus, Layers3 } from "lucide-react";
import type { View, ViewerEntry } from "./cases.js";

const number = new Intl.NumberFormat("ru-RU");

export function Inspector({
  entry,
  view,
  follow,
  onFocus,
}: {
  entry?: ViewerEntry;
  view: View;
  follow: (view: View, key: string) => void;
  onFocus?: () => void;
}) {
  if (!entry)
    return (
      <aside className="inspector">
        <p className="empty-result">Нет выбранного элемента</p>
      </aside>
    );
  const isFile = view === "files";
  const { batch } = entry;
  return (
    <aside className="inspector" aria-label="Подробности">
      <div className="inspector-heading">
        <span className="inspector-icon" aria-hidden="true">
          {isFile ? <FileCode2 size={19} /> : <Layers3 size={19} />}
        </span>
        <div className="inspector-title">
          <span className="section-label">
            {entry.oversized
              ? "Партия сверх лимита"
              : isFile
                ? "Файл"
                : "Партия миграции"}
          </span>
          <h2>{entry.key.split("/").at(-1)}</h2>
        </div>
      </div>
      {isFile && <code className="inspector-path">{entry.key}</code>}
      <dl className="inspector-facts">
        <div>
          <dt>Строки</dt>
          <dd>{number.format(entry.lines)}</dd>
        </div>
        {isFile ? (
          <div>
            <dt>Партия</dt>
            <dd>
              {batch ? (
                <button
                  type="button"
                  className="text-link"
                  onClick={() => follow("batches", batch)}
                >
                  {batch}
                  <ArrowRight size={13} aria-hidden="true" />
                </button>
              ) : (
                "—"
              )}
            </dd>
          </div>
        ) : (
          <div>
            <dt>Файлы</dt>
            <dd>{entry.files?.length ?? 0}</dd>
          </div>
        )}
      </dl>
      {onFocus && (
        <button type="button" className="inspector-action" onClick={onFocus}>
          <Focus size={15} aria-hidden="true" />
          Показать прямые связи
        </button>
      )}
      <Relations
        title={isFile ? "Импорты" : "Зависит от партий"}
        keys={entry.dependsOn}
        follow={(key) => follow(view, key)}
      />
      {!isFile && (
        <Relations
          title="Состав партии"
          keys={entry.files ?? []}
          follow={(key) => follow("files", key)}
        />
      )}
      <Relations
        title={isFile ? "Импортируют этот файл" : "Зависящие партии"}
        keys={entry.usedBy}
        follow={(key) => follow(view, key)}
      />
    </aside>
  );
}

export function Relations({
  title,
  keys,
  follow,
}: {
  title: string;
  keys: string[];
  follow: (key: string) => void;
}) {
  return (
    <div className="relations">
      <h3>
        {title}
        <span>{keys.length}</span>
      </h3>
      {keys.length ? (
        <ul>
          {keys.map((key) => (
            <li key={key}>
              <button type="button" title={key} onClick={() => follow(key)}>
                <span>{key}</span>
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p>Нет</p>
      )}
    </div>
  );
}
