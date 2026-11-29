import { describe, it, expect, afterEach } from "vitest";
import { cronAuthorized, appOrCronAuthorized } from "./apiAuth";

const orig = process.env.CRON_SECRET;
const origApp = process.env.APP_URL;
afterEach(() => {
  process.env.CRON_SECRET = orig;
  process.env.APP_URL = origApp;
});

function req(opts: { auth?: string; secretParam?: string } = {}): Request {
  const url = opts.secretParam ? `https://x.test/api?secret=${opts.secretParam}` : "https://x.test/api";
  return new Request(url, { headers: opts.auth ? { authorization: opts.auth } : {} });
}

describe("cronAuthorized (fail-closed)", () => {
  it("DENIES when CRON_SECRET is unset (old code opened here)", () => {
    delete process.env.CRON_SECRET;
    expect(cronAuthorized(req({ auth: "Bearer whatever" }))).toBe(false);
  });

  it("accepts a matching Bearer token (Vercel cron / server-to-server)", () => {
    process.env.CRON_SECRET = "s3cr3t";
    expect(cronAuthorized(req({ auth: "Bearer s3cr3t" }))).toBe(true);
  });

  it("accepts a matching ?secret= query param (cron-job.org)", () => {
    process.env.CRON_SECRET = "s3cr3t";
    expect(cronAuthorized(req({ secretParam: "s3cr3t" }))).toBe(true);
  });

  it("rejects a wrong secret", () => {
    process.env.CRON_SECRET = "s3cr3t";
    expect(cronAuthorized(req({ auth: "Bearer nope", secretParam: "nope" }))).toBe(false);
  });

  it("rejects a request with no credentials", () => {
    process.env.CRON_SECRET = "s3cr3t";
    expect(cronAuthorized(req())).toBe(false);
  });
});


function reqWith(headers: Record<string, string> = {}, url = "https://x.test/api"): Request {
  return new Request(url, { headers });
}

describe("appOrCronAuthorized (UI origin or CRON_SECRET)", () => {
  it("DENIES an unauthenticated request when APP_URL is unset (empty Origin must not match empty APP_URL)", () => {
    delete process.env.CRON_SECRET;
    delete process.env.APP_URL;
    expect(appOrCronAuthorized(reqWith())).toBe(false);
  });

  it("DENIES a request with no Origin and no secret even if APP_URL is set", () => {
    process.env.CRON_SECRET = "s3cr3t";
    process.env.APP_URL = "https://character-studio-mocha.vercel.app";
    expect(appOrCronAuthorized(reqWith())).toBe(false);
  });

  it("accepts a same-origin browser request from the deployed app (*.vercel.app)", () => {
    delete process.env.CRON_SECRET;
    expect(appOrCronAuthorized(reqWith({ origin: "https://character-studio-mocha.vercel.app" }))).toBe(true);
  });

  it("accepts a localhost browser request from the app UI", () => {
    delete process.env.CRON_SECRET;
    expect(appOrCronAuthorized(reqWith({ origin: "http://localhost:3000" }))).toBe(true);
  });

  it("accepts an Origin that exactly matches APP_URL (custom domain)", () => {
    delete process.env.CRON_SECRET;
    process.env.APP_URL = "https://studio.example.com";
    expect(appOrCronAuthorized(reqWith({ origin: "https://studio.example.com" }))).toBe(true);
  });

  it("rejects a lookalike Origin such as evilvercel.app", () => {
    process.env.CRON_SECRET = "s3cr3t";
    delete process.env.APP_URL;
    expect(appOrCronAuthorized(reqWith({ origin: "https://evilvercel.app" }))).toBe(false);
  });

  it("accepts a server-to-server call with a matching Bearer token and no Origin", () => {
    process.env.CRON_SECRET = "s3cr3t";
    expect(appOrCronAuthorized(reqWith({ authorization: "Bearer s3cr3t" }))).toBe(true);
  });
});
