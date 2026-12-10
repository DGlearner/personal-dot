import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { NodeTracerProvider, SimpleSpanProcessor, InMemorySpanExporter } from "@opentelemetry/sdk-trace-node";
import { createApp } from "../src/server.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { RunTracing } from "../src/infra/langfuse.js";
import { fixtureModel } from "../src/infra/model.js";
import { ResumeOcr } from "../src/infra/resume-ocr.js";
import type { Task } from "../src/types.js";

function samplePdf() {
  const stream = "BT /F1 12 Tf 50 750 Td (Projects) Tj 0 -20 Td (PRIVATE-RESUME-SAMPLE) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += (index + 1) + " 0 obj\n" + object + "\nendobj\n";
    return offset;
  });
  const xref = pdf.length;
  pdf += "xref\n0 6\n0000000000 65535 f \n" +
    offsets.map((offset) => String(offset).padStart(10, "0") + " 00000 n \n").join("") +
    "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";
  return Buffer.from(pdf);
}

test("PDF cleanup reports usage and classifies failures without exporting resume content", async () => {
  const store = new Store(":memory:");
  const exporter = new InMemorySpanExporter();
  const tracing = new RunTracing(new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
  const fixture = fixtureModel({ dotID: "resume", mode: "resume" } as Task);
  let mode: "good" | "invalid" | "provider" = "good";
  const app = createApp({ store, git: new GitWorkspace(), tracing, model: {
    ...fixture,
    streamFn(model) {
      if (mode === "provider") throw new Error("PRIVATE-PROVIDER-RESPONSE");
      const stream = createAssistantMessageEventStream();
      const data = { education: [], experience: [], projects: [
        { name: "PRIVATE-RESUME-SAMPLE", url: "", overview: "", period: "", content: [] },
      ], skills: [], other: [] };
      stream.push({ type: "done", reason: "stop", message: {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        stopReason: "stop", usage: { input: 7, output: 4, cacheRead: 1, cacheWrite: 0, totalTokens: 12,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [{ type: "text", text: mode === "invalid" ? "PRIVATE-INVALID-OUTPUT" : JSON.stringify(data) }],
      } });
      return stream;
    },
  } });
  const upload = () => app.inject({ method: "POST", url: "/api/resume/pdf",
    headers: { host: "localhost", "content-type": "application/pdf" }, payload: samplePdf() });
  try {
    const good = await upload();
    assert.equal(good.statusCode, 200, good.body);
    assert.equal(good.json().formatting, "formatted");
    assert.equal(good.json().usage.totalTokens, 12);
    mode = "invalid";
    const bad = (await upload()).json();
    assert.equal(bad.formattingError, "PDF_CLEANUP_INVALID_OUTPUT");
    assert.equal(bad.usage.reportedRequests, 1);
    assert.doesNotMatch(JSON.stringify(bad), /PRIVATE-INVALID-OUTPUT/);
    mode = "provider";
    const failed = (await upload()).json();
    assert.equal(failed.formattingError, "PDF_CLEANUP_PROVIDER_ERROR");
    assert.equal(failed.usage.requests, 1);
    assert.equal(failed.usage.reportedRequests, 0);
    assert.doesNotMatch(JSON.stringify(failed), /PRIVATE-PROVIDER-RESPONSE/);
    const spans = exporter.getFinishedSpans();
    const trace = spans.find((span) => span.name === "personal-dot.resume.pdf")!;
    const generation = spans.find((span) => span.name === "model.generate")!;
    assert.equal(generation.parentSpanContext?.spanId, trace.spanContext().spanId);
    const attributes = JSON.stringify(spans.map((span) => span.attributes));
    assert.match(attributes, /usage_details/);
    assert.match(attributes, /PDF_CLEANUP_INVALID_OUTPUT/);
    assert.match(attributes, /PDF_CLEANUP_PROVIDER_ERROR/);
    assert.doesNotMatch(attributes, /PRIVATE-/);
  } finally {
    await app.close();
    store.close();
  }
});

test("PDF archive writes and removes BLOBs atomically and legacy downloads survive failed migrations", async () => {
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace() });
  const pdf = samplePdf();
  const body = { title: "测试简历", fileName: "原件.pdf", content: "项目经历", pdfBase64: pdf.toString("base64") };
  const headers = { host: "localhost", "content-type": "application/json" };
  const path = "/api/workspace-memory/resume-pdfs";
  const save = () => app.inject({ method: "POST", url: path, headers: { ...headers, "idempotency-key": "pdf-save-test" }, payload: body });
  const download = (id: string) => app.inject({ url: path + "/" + id + "/download", headers });
  const blobs = () => store.db.prepare("SELECT count(*) AS count FROM resume_pdf_files").get()?.count;
  try {
    await app.ready();
    store.db.exec("CREATE TRIGGER reject_resume BEFORE INSERT ON records WHEN NEW.kind='workspace_resume_pdf' BEGIN SELECT RAISE(ABORT, 'injected save failure'); END");
    assert.notEqual((await save()).statusCode, 201);
    assert.equal(blobs(), 0);
    store.db.exec("DROP TRIGGER reject_resume");
    const stored = await save();
    assert.equal(stored.statusCode, 201, stored.body);
    const id = stored.json().id;
    assert.equal(blobs(), 1);
    assert.equal(store.get("workspace_resume_pdf_file", id), undefined);
    assert.deepEqual((await download(id)).rawPayload, pdf);

    store.put("workspace_resume_pdf", { id: "legacy", fileName: "legacy.pdf", title: "legacy", content: "legacy", savedAt: "" });
    store.put("workspace_resume_pdf_file", { id: "legacy", pdfBase64: body.pdfBase64 });
    store.db.exec("CREATE TRIGGER reject_legacy BEFORE DELETE ON records WHEN OLD.kind='workspace_resume_pdf_file' BEGIN SELECT RAISE(ABORT, 'injected migration failure'); END");
    assert.deepEqual((await download("legacy")).rawPayload, pdf);
    assert.equal(blobs(), 1);
    assert.ok(store.get("workspace_resume_pdf_file", "legacy"));
    store.db.exec("DROP TRIGGER reject_legacy");
    assert.deepEqual((await download("legacy")).rawPayload, pdf);
    assert.equal(blobs(), 2);
    assert.equal(store.get("workspace_resume_pdf_file", "legacy"), undefined);
    const removed = await app.inject({ method: "POST", url: path + "/" + id + "/delete", payload: {},
      headers: { ...headers, "idempotency-key": "pdf-delete-test" } });
    assert.equal(removed.statusCode, 200);
    assert.equal(blobs(), 1);
    assert.equal((await download(id)).statusCode, 404);
  } finally {
    await app.close();
    store.close();
  }
});

test("OCR limits concurrent work, reuses workers and language files, and reclaims idle workers", async () => {
  let starts = 0;
  let stops = 0;
  const paths: string[] = [];
  const ocr = new ResumeOcr(15, async (path) => {
    starts++;
    paths.push(path);
    return {
      recognize: async () => ({ data: { text: "测试" } }) as Awaited<ReturnType<Awaited<ReturnType<typeof import("tesseract.js").createWorker>>["recognize"]>>,
      terminate: async () => { stops++; return { jobId: "test", data: undefined }; },
    };
  });
  try {
    let unblock!: () => void;
    const blocked = new Promise<void>((done) => { unblock = done; });
    const first = ocr.run(async (recognize) => {
      await blocked;
      return recognize(Buffer.alloc(1));
    });
    await assert.rejects(ocr.run(async () => ""), /OCR_BUSY/);
    unblock();
    assert.equal(await first, "测试");
    await ocr.run((recognize) => recognize(Buffer.alloc(1)));
    assert.equal(starts, 1);
    await delay(55);
    assert.equal(stops, 1);
    await ocr.run((recognize) => recognize(Buffer.alloc(1)));
    assert.equal(starts, 2);
    assert.equal(paths[0], paths[1]);
  } finally {
    await ocr.close();
  }
  assert.equal(stops, 2);
  await assert.rejects(ocr.run(async () => ""), /OCR_BUSY/);
});
