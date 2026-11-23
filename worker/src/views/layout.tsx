import { raw } from "hono/html";
import type { Child } from "hono/jsx";
import type { Fmt } from "../fmt";

/** Embeds data for a page script as JSON (read with JSON.parse(el.textContent)). */
export function JsonData({ id, data }: { id: string; data: unknown }) {
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  return <script type="application/json" id={id} dangerouslySetInnerHTML={{ __html: json }} />;
}

export function Layout(props: { title?: string; path: string; f: Fmt; head?: Child; children?: Child }) {
  const { path, f } = props;
  const on = (cond: boolean) => (cond ? "on" : undefined);
  return (
    <>
    {raw("<!doctype html>")}
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{props.title ?? "Dive Log"}</title>
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <link rel="icon" href="/favicon.ico" sizes="32x32" />
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
        <link rel="stylesheet" href="/style.css" />
        <script src="/chart.umd.min.js"></script>
        {props.head}
      </head>
      <body>
        <header class="top">
          <a class="brand" href="/">Dive Log</a>
          <nav>
            <a href="/" class={on(path === "/" || path.startsWith("/dive"))}>Dives</a>
            <a href="/stats" class={on(path === "/stats")}>Stats</a>
          </nav>
          <div class="units">
            <a href="/units/metric" class={on(!f.imperial)}>m / °C</a>
            <a href="/units/imperial" class={on(f.imperial)}>ft / °F</a>
          </div>
        </header>
        <main>{props.children}</main>
      </body>
    </html>
    </>
  );
}
