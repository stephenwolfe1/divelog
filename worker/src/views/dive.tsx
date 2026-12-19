import type { Dive, Hint } from "../db";
import { type Fmt, parseTags, placeLines } from "../fmt";
import type { Media } from "../media";
import { JsonData, Layout } from "./layout";

interface Thing { name: string; distance_m: number }
export type ViewHint = Omit<Hint, "nearby_sites" | "dive_centres"> & {
  nearby_sites: Thing[];
  dive_centres: Thing[];
  sites_pending: boolean;
};

export interface DiveProps {
  path: string;
  f: Fmt;
  dive: Dive;
  profile: Record<string, unknown> | null;
  hint: ViewHint | null;
  nameHint: string | null;
  located: string;
  locatedCount: string | null;
  knownTags: string[];
  map: Record<string, unknown>;
  prev: { id: number } | null;
  next: { id: number } | null;
  prevEnrich: Record<string, unknown> | null;
  suggestions: Record<string, string[]>;
  saved: boolean;
  media: Media[];
  /** False for read-only viewers: no forms, upload or edit controls. */
  canEdit: boolean;
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;

function Gallery({ diveId, items, canEdit }: { diveId: number; items: Media[]; canEdit: boolean }) {
  if (!canEdit && !items.length) return null;
  return (
    <section class="card" id="media">
      <div class="card-head">
        <h2>Photos &amp; videos</h2>
        {canEdit && (
          <label class="ghost-button">
            Add photos or videos
            <input type="file" id="mediaInput" accept="image/*,video/*" multiple hidden data-dive={String(diveId)} />
          </label>
        )}
      </div>
      {canEdit && (
        <>
          <div id="dropZone" class="drop-zone">Drop photos or videos here</div>
          <div id="uploads"></div>
        </>
      )}
      {items.length > 0 && (
        <div class="gallery">
          {items.map((m, i) => (
            <figure class="media-tile" data-id={m.id} data-kind={m.kind}>
              <a href={`/media/${m.id}/file`} class="media-open" data-kind={m.kind} data-index={String(i)} data-caption={m.caption ?? ""}>
                {m.thumb_key
                  ? <img src={`/media/${m.id}/thumb`} alt={m.caption ?? m.filename ?? ""} loading="lazy" />
                  : <span class="media-placeholder">{m.kind === "video" ? "Video" : "Photo"}</span>}
                {m.kind === "video" && <span class="media-badge">▶ {m.duration_s ? clock(m.duration_s) : ""}</span>}
              </a>
              {canEdit ? (
                <>
                  <input class="media-caption" value={m.caption ?? ""} placeholder="Caption" data-id={m.id} />
                  <div class="media-actions">
                    <form method="post" action={`/media/${m.id}/move`}><input type="hidden" name="dir" value="up" /><button class="ghost" title="Move earlier" disabled={i === 0}>←</button></form>
                    <form method="post" action={`/media/${m.id}/move`}><input type="hidden" name="dir" value="down" /><button class="ghost" title="Move later" disabled={i === items.length - 1}>→</button></form>
                    <form method="post" action={`/media/${m.id}/delete`} class="media-delete"><button class="ghost danger" title="Delete">Delete</button></form>
                  </div>
                </>
              ) : m.caption ? <figcaption class="media-caption-text">{m.caption}</figcaption> : null}
            </figure>
          ))}
        </div>
      )}
      <div id="lightbox" class="lightbox" hidden>
        <button type="button" class="lb-close" aria-label="Close">×</button>
        <button type="button" class="lb-prev" aria-label="Previous">‹</button>
        <div class="lb-body"></div>
        <button type="button" class="lb-next" aria-label="Next">›</button>
      </div>
    </section>
  );
}

const dash = (v: unknown) => (v == null ? "–" : String(v));

const DETAILS: [keyof Dive & string, string][] = [
  ["site", "Site"], ["location", "Area"], ["country", "Country"], ["buddy", "Buddy"], ["operator", "Dive shop / boat"],
  ["suit", "Exposure suit"], ["weight", "Weight"], ["tank", "Tank"], ["visibility", "Visibility"],
];

/** The "Your details" card for read-only viewers: just the values that were filled in. */
function Details({ dive }: { dive: Dive }) {
  const rows = DETAILS.filter(([k]) => dive[k] != null && dive[k] !== "");
  if (!rows.length && !dive.rating && !dive.notes) return null;
  return (
    <section class="card">
      <h2>Details</h2>
      {(rows.length > 0 || dive.rating) && (
        <dl class="details">
          {rows.map(([k, label]) => <div><dt>{label}</dt><dd>{String(dive[k])}</dd></div>)}
          {dive.rating ? <div><dt>Rating</dt><dd class="stars">{"★".repeat(dive.rating)}</dd></div> : null}
        </dl>
      )}
      {dive.notes && <p class="notes">{dive.notes}</p>}
    </section>
  );
}

export function DivePage(p: DiveProps) {
  const { f, dive, hint } = p;
  const [title, where] = placeLines(dive);
  const dtags = parseTags(dive.tags);
  const seq = dive.seq ?? 0;

  const field = (name: keyof Dive & string, label: string, placeholder = "") => {
    const sugg = p.suggestions[name] ?? [];
    return (
      <label>
        <span>{label}</span>
        <input name={name} value={(dive[name] as string | null) ?? ""} placeholder={placeholder} list={sugg.length ? `dl-${name}` : undefined} />
        {sugg.length > 0 && <datalist id={`dl-${name}`}>{sugg.map((s) => <option value={s} />)}</datalist>}
      </label>
    );
  };

  const head = (
    <>
      <link rel="stylesheet" href="/leaflet/leaflet.css" />
      <script src="/leaflet/leaflet.js"></script>
    </>
  );

  return (
    <Layout path={p.path} f={f} title={`Dive ${dive.seq ?? ""} · ${dive.place || "Dive Log"}`} head={head}>
      <div class="crumbs">
        <a href="/">← All dives</a>
        <span class="spacer"></span>
        {p.prev && <a href={`/dive/${p.prev.id}`}>‹ Dive {seq - 1}</a>}
        {p.next && <a href={`/dive/${p.next.id}`}>Dive {seq + 1} ›</a>}
      </div>

      <h1>
        {dive.seq ? <span class="muted">#{dive.seq}</span> : null} {title || "Unknown site"}
      </h1>
      <p class="meta">
        {f.date(dive.start_local, "long")}
        {where && ` · ${where}`}
        {p.nameHint && p.nameHint !== (dive.site || dive.place) && ` · “${p.nameHint}”`}
        {" · "}<span class={`pill ${dive.source}`}>{dive.source}</span>{dive.device && ` · ${dive.device}`}
        {dive.lat != null && dive.lon != null && (
          <> · <a href={`https://www.openstreetmap.org/?mlat=${dive.lat}&mlon=${dive.lon}#map=14/${dive.lat}/${dive.lon}`} target="_blank" rel="noopener">map</a></>
        )}
      </p>
      {dtags.length > 0 && (
        <div class="tagbar head-tags">{dtags.map((t) => <a class="tag" href={`/?tag=${encodeURIComponent(t)}`}>{t}</a>)}</div>
      )}
      {p.saved && <p class="flash">Saved.</p>}
      {dive.hidden ? <p class="flash warn">Hidden: this dive isn't counted in your log or stats.</p> : null}

      <section class="tiles">
        <div class="tile"><div class="k">Max depth</div><div class="v">{f.depth(dive.max_depth_m)}</div></div>
        <div class="tile"><div class="k">Avg depth</div><div class="v">{f.depth(dive.avg_depth_m)}</div></div>
        <div class="tile"><div class="k">Duration</div><div class="v">{f.minutes(dive.duration_min)}</div></div>
        <div class="tile"><div class="k">Water</div><div class="v">
          {dive.min_temp_c != null
            ? <>{f.temp(dive.min_temp_c)}{dive.max_temp_c && dive.max_temp_c !== dive.min_temp_c ? `–${f.temp(dive.max_temp_c)}` : ""}</>
            : "–"}
        </div></div>
        <div class="tile"><div class="k">Gas</div><div class="v">{f.gas(dive.o2_pct, dive.he_pct)}</div></div>
        <div class="tile"><div class="k">Surface interval</div><div class="v">{dive.surface_interval_min ? f.minutes(dive.surface_interval_min) : "–"}</div></div>
        {dive.source === "watch" && (
          <>
            <div class="tile"><div class="k">Heart rate</div><div class="v">{dive.avg_hr || "–"}{dive.max_hr ? <small> / {dive.max_hr} max</small> : null}</div></div>
            <div class="tile"><div class="k">CNS</div><div class="v">{dash(dive.start_cns)}→{dash(dive.end_cns)}%</div></div>
            <div class="tile"><div class="k">Tissue N₂</div><div class="v">{dash(dive.start_n2)}→{dash(dive.end_n2)}%</div></div>
            <div class="tile"><div class="k">Gradient factors</div><div class="v">{dive.gf_low ? `${dive.gf_low}/${dive.gf_high}` : "–"}</div></div>
          </>
        )}
      </section>

      {p.profile ? (
        <section class="card">
          <h2>Profile</h2>
          <div class="chart-box"><canvas id="profile"></canvas></div>
          <div class="legend-toggles">
            <label><input type="checkbox" id="showTemp" /> Temperature</label>
            <label><input type="checkbox" id="showHr" /> Heart rate</label>
          </div>
          <JsonData id="profile-data" data={p.profile} />
        </section>
      ) : dive.source === "manual" ? (
        <p class="meta">Manual entry, so there's no depth profile.</p>
      ) : null}

      <Gallery diveId={dive.id} items={p.media} canEdit={p.canEdit} />

      {!p.canEdit && dive.eff_lat != null && (
        <section class="card">
          <div class="card-head">
            <h2>Location</h2>
            <span class="muted small" id="coordLabel"></span>
          </div>
          <div id="map"></div>
          <JsonData id="map-data" data={p.map} />
        </section>
      )}

      {p.canEdit && <section class="card">
        <div class="card-head">
          <h2>Location</h2>
          <span class="muted small" id="coordLabel"></span>
        </div>
        {p.located === "ok" && <p class="flash">Location saved{p.locatedCount && ` for ${p.locatedCount} dives that day`}. Suggestions below are updated.</p>}
        {p.located === "lookup-failed" && <p class="flash warn">Location saved, but the place lookup failed. Use "Look up place" below to try again.</p>}
        {p.located === "cleared" && <p class="flash">Picked location removed.</p>}
        <div class="map-search">
          <input type="search" id="placeSearch" placeholder="Search a place, e.g. Bonaire, Blue Hole, Cozumel…" />
          <button type="button" class="ghost" id="placeGo">Find</button>
        </div>
        <div id="placeResults" class="chips"></div>
        <div id="map"></div>
        <p class="muted small">
          {dive.lat != null && "Blue dot: the watch's GPS fix. "}Click the map or drag the pin to set where you dived.
        </p>
        <form method="post" action={`/dive/${dive.id}/location`} class="loc-form">
          <input type="hidden" name="lat" id="pickLat" />
          <input type="hidden" name="lon" id="pickLon" />
          <label class="inline"><input type="checkbox" name="scope" value="day" /> Also use for other dives that day with no location</label>
          <button type="submit" name="action" value="save" id="saveLoc" disabled>Save location</button>
          {dive.pick_lat != null && <button type="submit" name="action" value="clear" class="ghost danger">Remove picked location</button>}
        </form>
        {dive.eff_lat != null && (!hint || hint.via || hint.sites_pending) && (
          <form method="post" action={`/dive/${dive.id}/lookup`} class="loc-form" style="margin-top:8px">
            <button type="submit" class="ghost">Look up place &amp; nearby sites now</button>
            <span class="muted small">No place info saved for these coordinates yet.</span>
          </form>
        )}
        <JsonData id="map-data" data={p.map} />
      </section>}

      {p.canEdit && (hint || p.nameHint) && (
        <section class="card hints">
          <h2>Location suggestions</h2>
          {hint && (
            <>
              <p class="muted small">
                {hint.via
                  ? <>No GPS on this dive. Using <a href={`/dive/${hint.via.id}`}>dive #{hint.via.seq}</a> from the same trip.</>
                  : <>From this dive's GPS{hint.display_name && `: ${hint.display_name}`}.</>}
              </p>
              <div class="chips">
                {hint.area && <button type="button" class="chip" data-fill="location" data-value={hint.area}>Area: {hint.area}</button>}
                {hint.region && hint.region !== hint.area && (
                  <button type="button" class="chip" data-fill="location" data-value={hint.area ? `${hint.area}, ${hint.region}` : hint.region}>
                    Area: {hint.area ? `${hint.area}, ` : ""}{hint.region}
                  </button>
                )}
                {hint.country && <button type="button" class="chip" data-fill="country" data-value={hint.country}>Country: {hint.country}</button>}
              </div>
              {hint.nearby_sites.length > 0 && (
                <>
                  <p class="muted small">Mapped dive sites nearby (OpenStreetMap):</p>
                  <div class="chips">
                    {hint.nearby_sites.map((s) => (
                      <button type="button" class="chip" data-fill="site" data-value={s.name}>
                        {s.name} <span class="muted">{s.distance_m >= 1000 ? `${(s.distance_m / 1000).toFixed(1)} km` : `${s.distance_m} m`}</span>
                      </button>
                    ))}
                  </div>
                </>
              )}
              {hint.dive_centres.length > 0 && (
                <>
                  <p class="muted small">Dive shops nearby:</p>
                  <div class="chips">
                    {hint.dive_centres.map((s) => <button type="button" class="chip" data-fill="operator" data-value={s.name}>{s.name}</button>)}
                  </div>
                </>
              )}
            </>
          )}
          {p.nameHint && (
            <>
              <p class="muted small">From the Garmin activity name:</p>
              <div class="chips"><button type="button" class="chip" data-fill="site" data-value={p.nameHint}>Site: {p.nameHint}</button></div>
            </>
          )}
          <p class="muted small">Click a suggestion to put it in the form below.</p>
        </section>
      )}

      {!p.canEdit && <Details dive={dive} />}

      {p.canEdit && <section class="card">
        <div class="card-head">
          <h2>Your details</h2>
          {p.prevEnrich && <button type="button" class="ghost" id="copyPrev" title={`Fill site, location, buddy, operator and gear from dive ${seq - 1}`}>Copy from previous dive</button>}
        </div>
        <form method="post" class="enrich">
          {field("site", "Site", "e.g. Spotted Bay")}
          {field("location", "Area", dive.garmin_location || "e.g. Bonaire")}
          {field("country", "Country")}
          {field("buddy", "Buddy", "comma-separated")}
          {field("operator", "Dive shop / boat")}
          {field("suit", "Exposure suit", "e.g. 3mm full")}
          {field("weight", "Weight", "e.g. 6 kg")}
          {field("tank", "Tank", "e.g. AL80, 200→50 bar")}
          {field("visibility", "Visibility", "e.g. 20 m")}
          <label><span>Rating</span>
            <select name="rating">
              <option value="">–</option>
              {[1, 2, 3, 4, 5].map((r) => <option value={String(r)} selected={dive.rating === r || undefined}>{"★".repeat(r)}</option>)}
            </select>
          </label>
          <div class="wide tag-field">
            <span class="lbl">Tags</span>
            <div class="tag-editor" id="tagEditor">
              <span id="tagChips"></span>
              <input id="tagInput" list="dl-tags" placeholder="Add a tag and press Enter (wreck, night, turtle…)" autocomplete="off" />
            </div>
            <datalist id="dl-tags">{p.knownTags.map((t) => <option value={t} />)}</datalist>
            <input type="hidden" name="tags" id="tagsValue" value={dive.tags ?? ""} />
          </div>
          <label class="wide"><span>Notes</span><textarea name="notes" rows={5} placeholder="What you saw, conditions, anything worth remembering">{dive.notes ?? ""}</textarea></label>
          <div class="actions"><span id="saveStatus" class="save-status" aria-live="polite">Changes save automatically</span></div>
        </form>
        {p.prevEnrich && <JsonData id="prev-data" data={p.prevEnrich} />}
      </section>}

      {p.canEdit && <form method="post" action={`/dive/${dive.id}/hide`} class="hide-form">
        {dive.hidden ? (
          <>
            <input type="hidden" name="hidden" value="0" />
            <button type="submit" class="ghost">Restore this dive to my log</button>
          </>
        ) : (
          <>
            <input type="hidden" name="hidden" value="1" />
            <button type="submit" class="ghost danger">Not my dive: hide it</button>
            <span class="muted">Keeps the data but leaves it out of numbering and stats.</span>
          </>
        )}
      </form>}
      <script src="/js/dive.js"></script>
      <script src="/js/media.js"></script>
    </Layout>
  );
}
