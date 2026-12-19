import type { Dive } from "../db";
import { TRIP_WINDOW_DAYS } from "../db";
import { type Fmt, parseTags, placeLines } from "../fmt";
import { Layout } from "./layout";

export interface ListProps {
  path: string;
  f: Fmt;
  dives: Dive[];
  years: string[];
  total: number;
  missingSite: number;
  hidden: number;
  geoReady: boolean;
  filled: number | null;
  q: string;
  year: string;
  source: string;
  sort: string;
  needs: string;
  canEdit: boolean;
  tagCounts: [string, number][];
  activeTags: string[];
  tagUrl: (tag: string | null, only?: boolean) => string;
}

const SORTS: [string, string][] = [["newest", "Newest"], ["oldest", "Oldest"], ["deepest", "Deepest"], ["longest", "Longest"]];
const sel = (cond: boolean) => cond || undefined;

export function ListPage(p: ListProps) {
  const { f } = p;
  const anyFilter = p.q || p.year || p.source || p.needs || p.activeTags.length;
  return (
    <Layout path={p.path} f={f}>
      <form class="filters" method="get" action="/">
        <input type="search" name="q" value={p.q} placeholder="Search sites, buddies, notes, tags…" autofocus />
        <select name="year" onchange="this.form.submit()">
          <option value="">All years</option>
          {p.years.map((y) => <option value={y} selected={sel(y === p.year)}>{y}</option>)}
        </select>
        <select name="source" onchange="this.form.submit()">
          <option value="">Watch + manual</option>
          <option value="watch" selected={sel(p.source === "watch")}>Watch dives</option>
          <option value="manual" selected={sel(p.source === "manual")}>Manual dives</option>
        </select>
        <select name="sort" onchange="this.form.submit()">
          {SORTS.map(([k, label]) => <option value={k} selected={sel(k === p.sort)}>{label}</option>)}
        </select>
        {p.needs && <input type="hidden" name="needs" value={p.needs} />}
        {p.activeTags.map((t) => <input type="hidden" name="tag" value={t} />)}
        <button type="submit">Search</button>
      </form>

      {p.tagCounts.length > 0 && (
        <div class="tagbar">
          {p.tagCounts.map(([t, n]) => (
            <a class={`tag ${p.activeTags.includes(t) ? "on" : ""}`} href={p.tagUrl(t)}>{t} <span class="n">{n}</span></a>
          ))}
          {p.activeTags.length > 0 && <a class="tag clear" href={p.tagUrl(null, true)}>clear tags ×</a>}
        </div>
      )}
      <p class="meta">
        {p.dives.length}{p.needs !== "hidden" && ` of ${p.total}`} dives
        {p.activeTags.length > 0 && <> tagged {p.activeTags.map((t) => <><span class="tag on small-tag">{t}</span> </>)}</>}
        {anyFilter ? <> · <a href="/">clear filters</a></> : null}
        {p.canEdit && p.missingSite > 0 && !p.needs && <> · <a href="/?needs=site">{p.missingSite} dives need a site</a></>}
        {p.canEdit && p.hidden > 0 && p.needs !== "hidden" && <> · <a href="/?needs=hidden" class="muted">{p.hidden} hidden</a></>}
        {p.needs === "hidden" && " · showing hidden dives (not counted)"}
      </p>
      {p.filled != null && (
        <p class="flash">Filled area/country on {p.filled} dive{p.filled === 1 ? "" : "s"} from GPS.</p>
      )}
      {p.canEdit && p.geoReady && !p.needs && (
        <form method="post" action="/fill-locations" class="inline-form">
          <button type="submit" class="ghost">Fill empty area &amp; country from GPS</button>
          <span class="muted">Uses each dive's own GPS, or the nearest GPS dive within {TRIP_WINDOW_DAYS} days (same trip). Doesn't overwrite anything you've typed.</span>
        </form>
      )}

      <div class="table-wrap">
        <table class="dives">
          <thead>
            <tr><th>#</th><th>Date</th><th>Site</th><th class="num">Max</th><th class="num">Time</th><th class="num">Water</th><th>Gas</th><th></th></tr>
          </thead>
          <tbody>
            {p.dives.length === 0 && <tr><td colspan={8} class="empty">No dives match.</td></tr>}
            {p.dives.map((d) => {
              const [title, where] = placeLines(d);
              const dtags = parseTags(d.tags);
              return (
                <tr onclick={`location.href='/dive/${d.id}'`}>
                  <td class="muted">{d.seq || "–"}</td>
                  <td class="nowrap"><a href={`/dive/${d.id}`}>{f.date(d.start_local)}</a><div class="sub">{f.date(d.start_local, "time")}</div></td>
                  <td>
                    {title ? title : p.canEdit ? <span class="missing">Add site</span> : <span class="muted">Unknown site</span>}
                    {where && <div class="sub">{where}</div>}
                    {d.buddy && <div class="sub">with {d.buddy}</div>}
                    {dtags.length > 0 && (
                      <div class="row-tags">
                        {dtags.map((t) => (
                          <a class={`tag small-tag ${p.activeTags.includes(t) ? "on" : ""}`} href={p.tagUrl(t)} onclick="event.stopPropagation()">{t}</a>
                        ))}
                      </div>
                    )}
                  </td>
                  <td class="num">{f.depth(d.max_depth_m)}</td>
                  <td class="num">{f.minutes(d.duration_min)}</td>
                  <td class="num">{f.temp(d.min_temp_c)}</td>
                  <td>{f.gas(d.o2_pct, d.he_pct)}</td>
                  <td>
                    {d.source === "watch"
                      ? <span class="pill watch" title="Recorded on watch, with profile">watch</span>
                      : <span class="pill manual" title="Entered manually">manual</span>}
                    {d.rating ? <> <span class="stars">{"★".repeat(d.rating)}</span></> : null}
                    {d.media_count ? <> <span class="media-count" title={`${d.media_count} photos/videos`}>📷 {d.media_count}</span></> : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}
