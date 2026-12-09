import { Suspense } from "react";
import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import {
  addressPath,
  formatAddress,
  nextAddress,
  normalizeAddress,
  randomAddress,
} from "@/lib/address";
import { getClientIp } from "@/lib/clientIp";
import { config } from "@/lib/config";
import { getDevMode } from "@/lib/devMode";
import { getLikeCount } from "@/lib/engagement";
import { INTRO_COOKIE } from "@/lib/intro";
import type { PromptSegment } from "@/lib/prompts";
import { devFields, resolvePage, type ResolvedPage } from "@/lib/resolvePage";
import { SITE_DESCRIPTION, SITE_TITLE, socialMetadata } from "@/lib/siteMetadata";
import { getPage } from "@/lib/store";
import { isUnfurlBot } from "@/lib/unfurlBots";
import { DevBadge } from "./dev-badge";
import { IntroExperience } from "./intro-experience";
import { CrystallizingPage, PageContent, PlaceholderPage } from "./page-content";
import { Marks } from "./marks";
import { Nav } from "./nav";
import { Report } from "./report";

export const runtime = "nodejs";
export const maxDuration = 60; // Hobby cap; generations run 8–32s

/**
 * A shared address previews under its own name. Reads only the address
 * string: a preview fetcher must never be the thing that triggers a paid
 * generation. The bare root and invalid addresses keep the layout's title.
 */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ address?: string[] }>;
}): Promise<Metadata> {
  const { address: segments } = await params;
  const address = segments && normalizeAddress(segments);
  if (!address) return {};
  return socialMetadata(`${formatAddress(address)} · ${SITE_TITLE}`);
}

export default async function Page({
  params,
}: {
  params: Promise<{ address?: string[] }>;
}) {
  // Force request-time rendering (same guard as app/operator/page.tsx),
  // before anything whose result must differ per request: the bare-root
  // redirect below would otherwise prerender with one frozen "random"
  // address, and the committed-page branch touches no dynamic API when the
  // access gate is inert in production — raw pg queries are not a dynamic
  // signal — so Next could serve it from the full route cache, i.e. stale
  // pages and like counts.
  await connection();

  const { address: segments } = await params;
  // Link-preview fetchers (lib/unfurlBots) get an answer that costs nothing:
  // app/robots.ts lets them in on that promise.
  const unfurlBot = isUnfurlBot((await headers()).get("user-agent"));
  // The bare root is the random entry into the library. A preview fetcher
  // would follow that redirect and card a random address instead of the
  // site, so it gets the site's own tags on a plain 200.
  if (!segments) {
    if (unfurlBot) return <SiteCard />;
    redirect(addressPath(randomAddress()));
  }

  const address = normalizeAddress(segments);
  // notFound() must fire before any Suspense boundary so an invalid address gets
  // a real 404, not a 200 with noindex (Next streaming guide, "The HTTP contract").
  if (!address) notFound();

  const canonical = formatAddress(address);
  const nextHref = addressPath(nextAddress(address));

  // One fast lookup decides the shape of the response. A committed page renders
  // synchronously (instant revisits, no fallback flash); only a first visit (or
  // an in-flight one by another visitor) suspends behind the crystallizing page.
  const existing = await getPage(canonical);

  // Dev overlay gate (lib/devMode): the badge is only rendered when this visitor
  // holds the grant, so non-dev traffic sees no change.
  const devMode = await getDevMode();

  // First-visit intro (app/[[...address]]/intro-experience.tsx): the
  // cookie (lib/intro) is written client-side on the intro's own mount,
  // not on completion, so returning readers — including one who reloads
  // mid-intro — never render it. connection() above already forces this
  // route to request time, so reading a per-visitor cookie here doesn't
  // freeze one reader's state into the route cache for everyone else.
  // (Cleared client-side by app/about/replay-intro-link.tsx to replay it
  // on demand — same cookie, same path, no separate mechanism.)
  const showIntro = !(await cookies()).has(INTRO_COOKIE);

  return (
    <main className="mx-auto flex w-full max-w-2xl grow flex-col gap-8 p-8">
      <header className="flex items-baseline gap-4 font-mono text-sm text-neutral-500">
        <span className="shrink-0">{canonical}</span>
        <Nav nextHref={nextHref} />
      </header>
      {/* Mounted here, not before <main>: Intro itself is position:fixed
          (covers the viewport regardless of DOM position), but its
          "play intro again?" nudge (rendered by IntroExperience once the
          overlay's gone) needs a real in-flow spot — right after the
          header, before the page content, matching the design mock. */}
      {showIntro && <IntroExperience />}
      {existing?.status === "ok" ? (
        <CommittedPage
          address={canonical}
          text={existing.content ?? ""}
          devMode={devMode}
          {...devFields(existing.inputs, existing.model)}
        />
      ) : existing?.status === "taken_down" ? (
        <PlaceholderPage variant="taken_down" />
      ) : unfurlBot ? (
        <PlaceholderPage variant="explore" />
      ) : (
        <Suspense fallback={<CrystallizingPage />}>
          <PageBody address={canonical} devMode={devMode} />
        </Suspense>
      )}
    </main>
  );
}

/** What a preview fetcher sees at the bare root, in place of the redirect. */
function SiteCard() {
  return (
    <main className="mx-auto flex w-full max-w-2xl grow flex-col justify-center gap-4 p-8 text-center">
      <h1 className="font-serif text-2xl">{SITE_TITLE}</h1>
      <p className="font-serif italic text-neutral-500">{SITE_DESCRIPTION}</p>
    </main>
  );
}

/**
 * The slow path: crystallize (or wait for) a never-seen page, behind a Suspense
 * boundary so the shell above paints immediately. Only this path reads the
 * client IP (for the rate limit) and touches admission control — cache hits
 * render synchronously above and stay free. resolvePage throws on a
 * generation/moderation failure or wait timeout (it releases the reservation
 * first, so nothing is persisted) — rendered as `explore` — and returns
 * `explore` or `rate_limited` when admission control refuses generation
 * (spend cap vs. this visitor's own rate limit, lib/resolvePage.ts) — none of
 * these persist a row or throw to an error page. The address simply stays
 * dark until a later visit.
 */
async function PageBody({
  address,
  devMode,
}: {
  address: string;
  devMode: boolean;
}) {
  // Resolve to a plain value first; keep JSX construction out of the try/catch
  // (render errors wouldn't be caught there anyway — react-hooks/error-boundaries).
  let resolved: ResolvedPage | "explore";
  try {
    resolved = await resolvePage(address, { clientIp: await getClientIp() });
  } catch {
    resolved = "explore";
  }

  if (resolved === "explore" || resolved.status === "explore") {
    return <PlaceholderPage variant="explore" />;
  }
  if (resolved.status === "rate_limited") {
    return <PlaceholderPage variant="rate_limited" />;
  }
  if (resolved.status === "ok") {
    return (
      <CommittedPage
        address={address}
        text={resolved.text}
        devMode={devMode}
        model={resolved.model}
        generationMs={resolved.generationMs}
        moderationModel={resolved.moderationModel}
        moderationMs={resolved.moderationMs}
        prompt={resolved.prompt}
        promptSegments={resolved.promptSegments}
        promptVariant={resolved.promptVariant}
        temperature={resolved.temperature}
        provider={resolved.provider}
        maxTokens={resolved.maxTokens}
        seedWord={resolved.seedWord}
        pageWords={resolved.pageWords}
        startMode={resolved.startMode}
        ending={resolved.ending}
        actualWords={resolved.actualWords}
        cut={resolved.cut}
        damage={resolved.damage}
      />
    );
  }
  // taken_down can surface here if a takedown lands while we waited.
  return <PlaceholderPage variant="taken_down" />;
}

/**
 * A committed page, its dev overlay, and its reader marks (like count + dwell
 * timer). The like count is a fast indexed lookup fetched here so it's
 * co-located with the `ok` state — on the synchronous path it just adds one
 * quick query to the render; on the streamed path it resolves inside the
 * existing Suspense boundary. The dev badge (lib/devMode) only renders for a
 * visitor holding the dev grant; non-dev traffic sees no change.
 */
async function CommittedPage({
  address,
  text,
  devMode,
  model,
  generationMs,
  moderationModel,
  moderationMs,
  prompt,
  promptSegments,
  promptVariant,
  temperature,
  provider,
  maxTokens,
  seedWord,
  pageWords,
  startMode,
  ending,
  actualWords,
  cut,
  damage,
}: {
  address: string;
  text: string;
  devMode: boolean;
  model?: string;
  generationMs?: number;
  moderationModel?: string;
  moderationMs?: number;
  // Dev provenance (lib/resolvePage.ts ResolvedPage / devFields); populated on
  // both the synchronous committed-revisit path above and the streamed
  // fresh-generation path below, sourced from the stored PageInputs record.
  // Undefined only for rows committed before pages.inputs existed;
  // `promptSegments` additionally for rows predating segment tracking.
  prompt?: string;
  promptSegments?: PromptSegment[];
  promptVariant?: string;
  temperature?: number;
  provider?: string;
  maxTokens?: number;
  seedWord?: string;
  pageWords?: number;
  startMode?: string;
  ending?: string;
  actualWords?: number;
  cut?: boolean;
  damage?: string;
}) {
  const likeCount = await getLikeCount(address);
  return (
    <>
      <PageContent>{text}</PageContent>
      {devMode && (
        <DevBadge
          model={model}
          generationMs={generationMs}
          moderationModel={moderationModel}
          moderationMs={moderationMs}
          prompt={prompt}
          promptSegments={promptSegments}
          promptVariant={promptVariant}
          temperature={temperature}
          provider={provider}
          maxTokens={maxTokens}
          seedWord={seedWord}
          pageWords={pageWords}
          startMode={startMode}
          ending={ending}
          actualWords={actualWords}
          cut={cut}
          damage={damage}
        />
      )}
      <Marks address={address} initialCount={likeCount} />
      <Report address={address} contactEmail={config.reportContactEmail} />
    </>
  );
}
