import { checkIdentityMatch, checkStartFrameFace, extractFrames, faceGuardEnabled } from "@/lib/faceGuard";
import { NextResponse } from "next/server";
import { requireAppOrCron } from "@/lib/apiAuth";
import { stripPromptHeader } from "@/lib/promptClean";
import { fal } from "@fal-ai/client";
import { capKlingDuration, isContentPolicyRefusal, KLING_MAX_DURATION_SEC, refusalMessage } from "@/lib/videoCost";
import { supabase } from "@/lib/supabase";
import { recomputeBatchStatus } from "@/lib/dailyBatch";
import { isFlagOn } from "@/lib/featureFlags";
import { readReelRecipeMarker, type ReelRecipeMarker } from "@/lib/recovery/reelRecipes";
import { applyHookOverlayToBuffer, hookOverlayEnabled, hookOverlayExplicitlyOff } from "@/lib/video/hookOverlayPipeline";

export const runtime = "nodejs";
// 60 -> 120 (Phase 2): the final poll tick now may also run the hook overlay (ffmpeg re-encode of an
// 8-10 s clip, hard-capped at 70 s inside applyHookOverlayToBuffer) plus up to three uploads.
export const maxDuration = 120;

// Async reel-video pipeline — avoids the serverless timeout that kills long (3-4 min) video gens.
// One endpoint, called repeatedly by the client:
//   1st call (no active job)  → SUBMIT a fal.queue job, store its id, return {status:"generating"} fast.
//   next calls (active job)   → POLL fal.queue; when the video is done, for Kling add scene audio via
//                               a second mmaudio job; when everything is done, download → Supabase → ready.
// Job state is stored as JSON in chs_media.higgsfield_job_id under the key "falq".

const AUDIO_HINTS: Record<string, string> = {
  scene: "natural diegetic sounds only — fabric movement, soft breathing, ambient environment, no background music",
  ambient: "subtle ambient background music matching the mood",
  dialogue: "clear foreground voice and natural room tone, no music",
  silent: "",
};

interface FalQState {
  falq: true;
  model: string;       // fal endpoint id currently running
  requestId: string;
  phase: "video" | "audio";
  audioStyle: string;
  needsAudio: boolean; // kling + non-silent → run mmaudio after video
}

function clean(p: string): string {
  return stripPromptHeader(p);
}

// Hook overlay is decided per call: HOOK_OVERLAY_ENABLED=false/true wins, otherwise the character's
// hook_overlay_v1 flag (batch -> plan -> character). Only reels carrying a reel_recipe marker (curated
// hook text) are ever eligible — hook text never comes from anywhere else.
async function overlayEnabledFor(batchId: string | null): Promise<boolean> {
  const env = process.env.HOOK_OVERLAY_ENABLED;
  if (env === "false") return false;
  if (!batchId) return env === "true";
  try {
    const { data: plan } = await supabase.from("chs_daily_plans").select("character_id").eq("id", batchId).maybeSingle();
    if (!plan?.character_id) return env === "true";
    const { data: ch } = await supabase.from("chs_characters").select("feature_flags").eq("id", plan.character_id).maybeSingle();
    // An explicit hook_overlay_v1=false on the character is a hard per-character opt-out (wins over
    // HOOK_OVERLAY_ENABLED=true): no text is ever burned into that character's reels.
    if (hookOverlayExplicitlyOff(ch?.feature_flags)) return false;
    return hookOverlayEnabled(isFlagOn(ch?.feature_flags, "hook_overlay_v1"));
  } catch (e) {
    console.warn("[video-async] overlay flag lookup failed, overlay off:", e instanceof Error ? e.message : e);
    return false; // a flag lookup problem must never block publishing the raw reel
  }
}

// Face guard (flag reel_face_guard_v1, env REEL_FACE_GUARD wins). Returns the identity reference
// (character_sheet_url) when the guard is on for this batch, else null.
async function faceGuardFor(batchId: string | null): Promise<{ on: boolean; referenceUrl: string | null }> {
  const env = process.env.REEL_FACE_GUARD;
  if (env === "false" || !batchId) return { on: false, referenceUrl: null };
  try {
    const { data: plan } = await supabase.from("chs_daily_plans").select("character_id").eq("id", batchId).maybeSingle();
    if (!plan?.character_id) return { on: false, referenceUrl: null };
    const { data: ch } = await supabase.from("chs_characters").select("feature_flags, character_sheet_url").eq("id", plan.character_id).maybeSingle();
    const on = faceGuardEnabled(isFlagOn(ch?.feature_flags, "reel_face_guard_v1"));
    return { on, referenceUrl: (ch as { character_sheet_url?: string | null } | null)?.character_sheet_url ?? null };
  } catch (e) {
    console.warn("[video-async] face guard flag lookup failed, guard off:", e instanceof Error ? e.message : e);
    return { on: false, referenceUrl: null };
  }
}

async function uploadPublic(path: string, body: Buffer, contentType: string): Promise<string> {
  const { error: upErr } = await supabase.storage.from("character-media").upload(path, body, { contentType, upsert: true });
  if (upErr) throw new Error(`storage upload failed: ${upErr.message}`);
  const { data: pub } = supabase.storage.from("character-media").getPublicUrl(path);
  return `${pub.publicUrl}?t=${Date.now()}`;
}

function parseState(raw: string | null): FalQState | null {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    return j && j.falq ? (j as FalQState) : null;
  } catch {
    return null;
  }
}

// fal ApiError carries the real reason (field validation) in `.body`, while
// `.message` is just "Unprocessable Entity". Dig the detail out so failures are
// diagnosable instead of opaque.
function falErr(err: unknown, falModel?: string): string {
  let text = "";
  if (err && typeof err === "object") {
    const e = err as { message?: string; status?: number; body?: unknown };
    const body = e.body as { detail?: unknown; message?: unknown } | undefined;
    const detail = body?.detail ?? body?.message ?? e.body;
    if (detail) {
      const d = typeof detail === "string" ? detail : JSON.stringify(detail);
      text = `${e.message ?? "error"}: ${d}`;
    } else if (e.message) {
      text = e.message;
    }
  }
  if (!text) text = err instanceof Error ? err.message : String(err);

  // ByteDance/Seedance's anti-deepfake partner validation can reject a given generation as too
  // close to a real human likeness — but this is intermittent and scene/prompt-dependent, NOT a
  // guaranteed failure for photorealistic characters (confirmed: real generations complete fine).
  // When this specific rejection does occur, translate the opaque policy error into an actionable
  // instruction rather than leaving it as raw API text.
  if (isContentPolicyRefusal(text)) {
    return refusalMessage(falModel);
  }
  return text.slice(0, 400);
}

export async function POST(req: Request) {
  // Auth before any fal call or DB write: CRON_SECRET (Bearer / ?secret=) for
  // server-to-server (auto-media already sends the Bearer), or a same-origin
  // browser call from the app UI (MediaCard). See requireAppOrCron.
  const deny = requireAppOrCron(req);
  if (deny) return deny;

  const falApiKey = process.env.FAL_API_KEY;
  if (!falApiKey) return NextResponse.json({ error: "FAL_API_KEY not configured" }, { status: 500 });
  fal.config({ credentials: falApiKey });

  try {
    const { mediaId, model = "kling", audioStyle = "scene", promptOverride, forceRestart } = (await req.json()) as {
      mediaId?: string;
      model?: string;
      audioStyle?: "scene" | "ambient" | "dialogue" | "silent";
      promptOverride?: string;
      forceRestart?: boolean;
    };
    if (!mediaId) return NextResponse.json({ error: "mediaId is required" }, { status: 400 });

    const { data: media, error } = await supabase
      .from("chs_media")
      .select("id, slot, batch_id, higgsfield_prompt, higgsfield_job_id, media_url, visual_signature")
      .eq("id", mediaId)
      .single();
    if (error || !media) return NextResponse.json({ error: "Media not found" }, { status: 404 });

    let state = parseState(media.higgsfield_job_id);

    // forceRestart lets the client abandon a wedged job and submit a fresh one
    // (the regenerate flow uses this). Otherwise an existing job resumes on reload.
    if (state && forceRestart) {
      await supabase.from("chs_media").update({ higgsfield_job_id: null }).eq("id", mediaId);
      state = null;
    }

    // ── POLL an existing job ───────────────────────────────────
    // Any failure here (job errored on fal, expired, download/upload problem)
    // MUST clear the stored job id. Leaving it set poisons every future click —
    // including a switch to a different model — because we'd just re-poll the dead
    // job and re-throw the same error forever.
    if (state) {
      try {
        const status = await fal.queue.status(state.model, { requestId: state.requestId });
        const s = (status as { status?: string }).status;
        if (s !== "COMPLETED") {
          return NextResponse.json({ status: "generating", phase: state.phase });
        }

        const result = await fal.queue.result(state.model, { requestId: state.requestId });
        const outUrl =
          (result as { data?: { video?: { url?: string } } })?.data?.video?.url ??
          (result as { video?: { url?: string } })?.video?.url;
        if (!outUrl) throw new Error("fal result has no video url");

        // Kling video done but still needs audio → submit mmaudio as a second job.
        if (state.phase === "video" && state.needsAudio) {
          const sub = await fal.queue.submit("fal-ai/mmaudio-v2", {
            input: { video_url: outUrl, prompt: AUDIO_HINTS[state.audioStyle] ?? AUDIO_HINTS.scene, num_steps: 25 },
          });
          const newState: FalQState = { ...state, model: "fal-ai/mmaudio-v2", requestId: (sub as { request_id: string }).request_id, phase: "audio" };
          await supabase.from("chs_media").update({ higgsfield_job_id: JSON.stringify(newState) }).eq("id", mediaId);
          return NextResponse.json({ status: "generating", phase: "audio" });
        }

        // Final video ready → download (+ optional hook overlay) + upload to Supabase Storage.
        const vid = await fetch(outUrl);
        if (!vid.ok) throw new Error(`download failed ${vid.status}`);
        const buf = Buffer.from(await vid.arrayBuffer());

        // Face guard (c): identity check at 4 s and 7.5 s vs the character reference. A mismatch is
        // HELD (never published): raw clip -> source_url, media_url empty, retry ceiling, flagged.
        const fg = await faceGuardFor(media.batch_id);
        if (fg.on && fg.referenceUrl) {
          try {
            const frames = await extractFrames(buf, [4, 7.5]);
            const id = await checkIdentityMatch(fg.referenceUrl, frames);
            const sigBase = (media.visual_signature as Record<string, unknown> | null) ?? {};
            const faceGuardSig = { ...((sigBase.face_guard as Record<string, unknown> | undefined) ?? {}), identity: { ok: id.ok, scores: id.scores, reason: id.reason.slice(0, 300), at: new Date().toISOString() } };
            if (!id.ok) {
              console.error(`[video-async] FACE GUARD identity mismatch media=${mediaId} scores=${JSON.stringify(id.scores)}: ${id.reason}`);
              const rawUrl = await uploadPublic(`videos/${mediaId}-raw.mp4`, buf, "video/mp4");
              await supabase.from("chs_media").update({
                media_url: null, source_url: rawUrl, generation_status: "failed", retry_count: 3, status: "pending",
                higgsfield_job_id: null,
                last_error: `face_guard_hold: identity mismatch at 4s/7.5s (scores ${id.scores.join("/")}) — ${id.reason}`.slice(0, 500),
                visual_signature: { ...sigBase, face_guard: faceGuardSig },
              }).eq("id", mediaId);
              await recomputeBatchStatus(media.batch_id);
              return NextResponse.json({ status: "error", error: "face_guard_hold: identity mismatch", sourceUrl: rawUrl, scores: id.scores }, { status: 422 });
            }
            (media as { visual_signature: unknown }).visual_signature = { ...sigBase, face_guard: faceGuardSig };
          } catch (fgErr) {
            // Vision/ffmpeg infrastructure problem: do not block the reel, but leave a trace.
            console.warn(`[video-async] face guard identity check errored (not blocking) media=${mediaId}:`, fgErr instanceof Error ? fgErr.message : fgErr);
          }
        }

        // Hook overlay (Phase 2, default off). raw -> source_url, overlay -> media_url.
        const marker = readReelRecipeMarker(media.visual_signature);
        if (marker && (await overlayEnabledFor(media.batch_id))) {
          const outcome = await applyHookOverlayToBuffer({ video: buf, hookText: marker.hook_text, relaxed: !!marker.experiment, position: marker.overlay_position ?? "lower" /* face sits in the upper third (face guard) — top overlay covered it */, ...(marker.end_text ? { endText: marker.end_text } : {}) });
          const sigWith = (status: string, detail?: string) => ({
            ...((media.visual_signature as Record<string, unknown> | null) ?? {}),
            reel_recipe: { ...marker, overlay_status: status, ...(detail ? { overlay_detail: detail.slice(0, 300) } : {}) } satisfies ReelRecipeMarker,
          });

          if (outcome.kind === "applied") {
            const rawUrl = await uploadPublic(`videos/${mediaId}-raw.mp4`, buf, "video/mp4");
            const overlayUrl = await uploadPublic(`videos/${mediaId}.mp4`, outcome.video, "video/mp4");
            let coverUrl: string | null = null;
            if (outcome.cover) {
              try {
                coverUrl = await uploadPublic(`videos/${mediaId}-cover.jpg`, outcome.cover, "image/jpeg");
              } catch (coverErr) {
                console.warn("[video-async] cover upload failed (ignored):", coverErr instanceof Error ? coverErr.message : coverErr);
              }
            }
            console.log(`[video-async] hook overlay applied media=${mediaId} ms=${outcome.ms} text="${outcome.hookText}"`);
            await supabase
              .from("chs_media")
              .update({
                media_url: overlayUrl,
                source_url: rawUrl,
                ...(coverUrl ? { thumbnail_url: coverUrl } : {}),
                generation_status: "completed",
                status: "ready",
                higgsfield_job_id: null,
                last_error: null,
                visual_signature: sigWith("applied", outcome.endCard ? `end_card=${outcome.endCard}${outcome.endDetail ? `: ${outcome.endDetail}` : ""}` : undefined),
              })
              .eq("id", mediaId);
            await recomputeBatchStatus(media.batch_id);
            return NextResponse.json({ status: "ready", url: overlayUrl, overlay: "applied" });
          }

          if (outcome.kind === "needs_review") {
            // The hook TEXT itself is invalid. Do not publish: keep the raw clip in source_url,
            // leave media_url empty (from-batch only publishes rows with a media_url) and mark the
            // row failed with retry_count at the reconcile ceiling so neither reconcileFailedSlots
            // nor auto-media re-submits (= pays for) another video.
            const detail = outcome.issues.map((i) => `${i.code}${i.detail ? `(${i.detail})` : ""}`).join(", ");
            console.error(`[video-async] hook overlay NEEDS REVIEW media=${mediaId} text="${outcome.hookText}": ${detail}`);
            const rawUrl = await uploadPublic(`videos/${mediaId}-raw.mp4`, buf, "video/mp4");
            await supabase
              .from("chs_media")
              .update({
                media_url: null,
                source_url: rawUrl,
                generation_status: "failed",
                retry_count: 3,
                status: "pending",
                higgsfield_job_id: null,
                last_error: `needs_review: hook text "${outcome.hookText}" invalid — ${detail}`.slice(0, 500),
                visual_signature: sigWith("needs_review", detail),
              })
              .eq("id", mediaId);
            await recomputeBatchStatus(media.batch_id);
            return NextResponse.json({ status: "error", error: `needs_review: hook text invalid — ${detail}`, sourceUrl: rawUrl }, { status: 422 });
          }

          // render_failed: infrastructure problem -> publish the raw reel without overlay.
          console.error(`[video-async] hook overlay render failed, publishing WITHOUT overlay media=${mediaId}: ${outcome.error}`);
          const rawOnlyUrl = await uploadPublic(`videos/${mediaId}.mp4`, buf, "video/mp4");
          await supabase
            .from("chs_media")
            .update({
              media_url: rawOnlyUrl,
              source_url: rawOnlyUrl,
              generation_status: "completed",
              status: "ready",
              higgsfield_job_id: null,
              last_error: null,
              visual_signature: sigWith("render_failed", outcome.error),
            })
            .eq("id", mediaId);
          await recomputeBatchStatus(media.batch_id);
          return NextResponse.json({ status: "ready", url: rawOnlyUrl, overlay: "render_failed" });
        }

        const finalUrl = await uploadPublic(`videos/${mediaId}.mp4`, buf, "video/mp4");

        await supabase
          .from("chs_media")
          .update({ media_url: finalUrl, source_url: finalUrl, generation_status: "completed", status: "ready", higgsfield_job_id: null, last_error: null })
          .eq("id", mediaId);
        await recomputeBatchStatus(media.batch_id);

        return NextResponse.json({ status: "ready", url: finalUrl });
      } catch (pollErr) {
        const detail = falErr(pollErr, state.model);
        console.warn("[video-async] job cleared after poll failure:", detail);
        // Content-policy refusal is terminal (retry_count at ceiling) so reconcile never re-bills it.
        await supabase
          .from("chs_media")
          .update({ higgsfield_job_id: null, generation_status: "failed", last_error: detail, ...(isContentPolicyRefusal(detail) ? { retry_count: 3 } : {}) })
          .eq("id", mediaId);
        return NextResponse.json({ status: "error", error: detail }, { status: 502 });
      }
    }

    // ── SUBMIT a new job ───────────────────────────────────────
    // Look up the start frame from the same batch (image-to-video anchor).
    let startFrameUrl: string | null = null;
    const { data: sf } = await supabase
      .from("chs_media")
      .select("id, media_url")
      .eq("batch_id", media.batch_id)
      .eq("slot", "reel_start_frame")
      .single();
    if (sf?.media_url) startFrameUrl = sf.media_url;

    // Face guard (b): the start frame is the identity anchor for i2v. No visible face -> send the
    // start frame back for exactly ONE regeneration via reconcile (retry_count 2 of 3) and park this
    // video for one more reconcile pass; a second failure blocks both rows at the ceiling + flags.
    if (startFrameUrl && sf?.id) {
      const fg = await faceGuardFor(media.batch_id);
      if (fg.on) {
        try {
          const chk = await checkStartFrameFace(startFrameUrl);
          if (!chk.ok) {
            const sigBase = (media.visual_signature as Record<string, unknown> | null) ?? {};
            const prev = ((sigBase.face_guard as { start_fails?: number } | undefined)?.start_fails ?? 0) + 1;
            const final = prev >= 2;
            const why = `face_guard_${final ? "block" : "regen"}: start frame has no clearly visible face (${chk.reason})`.slice(0, 500);
            console.error(`[video-async] FACE GUARD start frame failed media=${mediaId} start=${sf.id} attempt=${prev}: ${chk.reason}`);
            await supabase.from("chs_media").update({ generation_status: "failed", retry_count: final ? 3 : 2, last_error: why }).eq("id", sf.id);
            await supabase.from("chs_media").update({
              generation_status: "failed", retry_count: final ? 3 : 2, higgsfield_job_id: null, last_error: why,
              visual_signature: { ...sigBase, face_guard: { ...((sigBase.face_guard as Record<string, unknown> | undefined) ?? {}), start_fails: prev, start_check: chk } },
            }).eq("id", mediaId);
            await recomputeBatchStatus(media.batch_id);
            return NextResponse.json({ status: "error", error: why }, { status: 422 });
          }
        } catch (fgErr) {
          console.warn(`[video-async] face guard start check errored (not blocking) media=${mediaId}:`, fgErr instanceof Error ? fgErr.message : fgErr);
        }
      }
    }

    // Persist an edited prompt (regenerate flow) so it's used + kept for future runs.
    if (promptOverride?.trim() && promptOverride.trim() !== media.higgsfield_prompt) {
      await supabase.from("chs_media").update({ higgsfield_prompt: promptOverride.trim() }).eq("id", mediaId);
    }
    const prompt = clean((promptOverride?.trim() || media.higgsfield_prompt || ""));
    const cinematic = `Cinematic 9:16 vertical video. Real person. Natural movement. ${prompt}`;

    let falModel: string;
    let input: Record<string, unknown>;
    let needsAudio = false;

    if (model === "kling") {
      // v3 (verified this session against the real @fal-ai/client types + real paid test calls):
      // the image-to-video variant's source-image field is start_image_url, not image_url — a real
      // breaking rename from v2.1/v1.6. v3 also defaults generate_audio to true; sending it
      // explicitly as false is mandatory here, not optional — needsAudio below still drives a
      // SEPARATE mmaudio pass afterward (unchanged), so leaving v3's own audio on would double it.
      //
      // Deliberately NOT using end_image_url here, even though it's a real, verified v3 capability
      // (see lib/klingProvider.ts) — tested pairing reel_start_frame with story_bts as start/end and
      // rejected it: story_bts is an independently-published Story asset, not a narrative
      // continuation of the reel, and forcing Kling to converge on it produced visibly wrong physics
      // (hair moving backward against the described motion) to hit that end pose in time. The reel
      // stays single-image i2v — captivating on its own, not anchored to an unrelated end frame.
      // Phase 2 reel recipes carry their own negative prompt (e.g. ootd_stop allows walking in) and
      // target duration (8 s, inside REEL_DURATION_GATE). Every other reel is untouched.
      const recipe = readReelRecipeMarker(media.visual_signature);
      const recipeExtras = recipe
        ? { duration: String(capKlingDuration(recipe.target_duration_sec)), ...(recipe.negative_prompt ? { negative_prompt: recipe.negative_prompt } : {}) }
        : { duration: String(KLING_MAX_DURATION_SEC) }; // cost cap: Kling never > 8 s
      falModel = startFrameUrl ? "fal-ai/kling-video/v3/pro/image-to-video" : "fal-ai/kling-video/v3/pro/text-to-video";
      input = startFrameUrl
        ? { prompt: cinematic, ...recipeExtras, start_image_url: startFrameUrl, generate_audio: false }
        : { prompt: cinematic, ...recipeExtras, aspect_ratio: "9:16", generate_audio: false };
      needsAudio = audioStyle !== "silent"; // Kling's own audio is forced off above → mmaudio after
    } else if (model === "seedance-fast" || model === "seedance-i2v") {
      // Identity holds ONLY if the start frame clearly shows her face (see archetypeDeck reel_start_frame).
      // Explicit 9:16 (not "auto", which can reframe/crop the face) + highest resolution the tier allows.
      if (!startFrameUrl) return NextResponse.json({ error: "Seedance i2v needs a start frame" }, { status: 422 });
      const fast = model === "seedance-fast";
      falModel = fast ? "bytedance/seedance-2.0/fast/image-to-video" : "bytedance/seedance-2.0/image-to-video";
      input = { prompt: cinematic, image_url: startFrameUrl, resolution: fast ? "720p" : "1080p", duration: "5", aspect_ratio: "9:16", generate_audio: audioStyle !== "silent" };
    } else if (model === "seedance-ref") {
      falModel = "bytedance/seedance-2.0/reference-to-video";
      const images = startFrameUrl ? [startFrameUrl] : [];
      input = { prompt: `@Image1 ${prompt}`, image_urls: images, resolution: "1080p", duration: "5", aspect_ratio: "9:16", generate_audio: audioStyle !== "silent" };
    } else {
      return NextResponse.json({ error: `Unsupported async video model: ${model}` }, { status: 400 });
    }

    let sub: { request_id: string };
    try {
      sub = await fal.queue.submit(falModel, { input }) as { request_id: string };
    } catch (subErr) {
      // Surface fal's real rejection reason (bad param, unfetchable image, …)
      // and persist it so the card shows why instead of a blank "generating".
      const detail = falErr(subErr, falModel);
      console.error("[video-async] submit failed:", detail);
      await supabase
        .from("chs_media")
        .update({ generation_status: "failed", last_error: detail, ...(isContentPolicyRefusal(detail) ? { retry_count: 3 } : {}) })
        .eq("id", mediaId);
      return NextResponse.json({ status: "error", error: detail }, { status: 502 });
    }

    const newState: FalQState = {
      falq: true,
      model: falModel,
      requestId: sub.request_id,
      phase: "video",
      audioStyle,
      needsAudio,
    };
    await supabase
      .from("chs_media")
      .update({ generation_status: "generating", last_error: null, higgsfield_job_id: JSON.stringify(newState) })
      .eq("id", mediaId);

    return NextResponse.json({ status: "generating", phase: "video", submitted: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[video-async]", msg);
    return NextResponse.json({ status: "error", error: msg.slice(0, 400) }, { status: 500 });
  }
}
