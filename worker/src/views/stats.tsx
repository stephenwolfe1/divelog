import type { Dive } from "../db";
import type { Fmt } from "../fmt";
import { JsonData, Layout } from "./layout";

export interface YearStats { dives: number; minutes: number; max: number }

export type StatsProps = { path: string; f: Fmt } & (
  | { empty: true }
  | {
      empty: false;
      n: number;
      watch: number;
      totalMin: number;
      deepest: Dive;
      longest: Dive;
      coldest: Dive | null;
      avgMax: number;
      places: [string, number][];
      gases: [string, number][];
      buddies: [string, number][];
      byYear: [string, YearStats][];
      charts: Record<string, unknown>;
    }
);

const hours = (min: number) => (min / 60).toFixed(1);

export function StatsPage(p: StatsProps) {
  const { f } = p;
  if (p.empty) {
    return <Layout path={p.path} f={f} title="Stats · Dive Log"><p class="empty">No dives yet.</p></Layout>;
  }
  const sub = (d: Dive) => d.place || f.date(d.start_local);
  return (
    <Layout path={p.path} f={f} title="Stats · Dive Log">
      <h1>Stats</h1>
      <section class="tiles">
        <div class="tile"><div class="k">Dives</div><div class="v">{p.n}</div><div class="sub">{p.watch} watch · {p.n - p.watch} manual</div></div>
        <div class="tile"><div class="k">Time underwater</div><div class="v">{hours(p.totalMin)} h</div></div>
        <div class="tile"><div class="k">Deepest</div><div class="v"><a href={`/dive/${p.deepest.id}`}>{f.depth(p.deepest.max_depth_m)}</a></div><div class="sub">{sub(p.deepest)}</div></div>
        <div class="tile"><div class="k">Longest</div><div class="v"><a href={`/dive/${p.longest.id}`}>{f.minutes(p.longest.duration_min)}</a></div><div class="sub">{sub(p.longest)}</div></div>
        <div class="tile"><div class="k">Avg max depth</div><div class="v">{f.depth(p.avgMax)}</div></div>
        {p.coldest && <div class="tile"><div class="k">Coldest</div><div class="v"><a href={`/dive/${p.coldest.id}`}>{f.temp(p.coldest.min_temp_c)}</a></div><div class="sub">{sub(p.coldest)}</div></div>}
      </section>

      <div class="grid2">
        <section class="card"><h2>Dives per year</h2><div class="chart-box short"><canvas id="perYear"></canvas></div></section>
        <section class="card"><h2>Max depth</h2><div class="chart-box short"><canvas id="depth"></canvas></div></section>
      </div>

      <div class="grid2">
        <section class="card">
          <h2>Places</h2>
          <table class="mini">{p.places.map(([pl, c]) => <tr><td><a href={`/?q=${encodeURIComponent(pl)}`}>{pl}</a></td><td class="num">{c}</td></tr>)}</table>
        </section>
        <section class="card">
          <h2>Gas</h2>
          <table class="mini">{p.gases.map(([g, c]) => <tr><td>{g}</td><td class="num">{c}</td></tr>)}</table>
          {p.buddies.length > 0 && (
            <>
              <h2>Buddies</h2>
              <table class="mini">{p.buddies.map(([b, c]) => <tr><td><a href={`/?q=${encodeURIComponent(b)}`}>{b}</a></td><td class="num">{c}</td></tr>)}</table>
            </>
          )}
        </section>
      </div>

      <section class="card">
        <h2>By year</h2>
        <div class="table-wrap">
          <table class="mini">
            <tr><th>Year</th><th class="num">Dives</th><th class="num">Hours</th><th class="num">Deepest</th></tr>
            {p.byYear.map(([y, v]) => (
              <tr><td><a href={`/?year=${y}`}>{y}</a></td><td class="num">{v.dives}</td><td class="num">{hours(v.minutes)}</td><td class="num">{f.depth(v.max)}</td></tr>
            ))}
          </table>
        </div>
      </section>
      <JsonData id="charts-data" data={p.charts} />
      <script src="/js/stats.js"></script>
    </Layout>
  );
}
