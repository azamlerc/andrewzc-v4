import assert from "node:assert/strict";
import test from "node:test";
import { uploadAlbumBatches } from "../commands/album-upload-batches.js";

const photos = Array.from({ length: 22 }, (_, i) => ({ id: i + 1, captureDate: "2017-09-30" }));

function fixture() {
  const checkpoint = { completed: [] };
  const committed = new Set();
  const uploads = [];
  const counts = [];
  const finalized = [];
  const dependencies = {
    async presign(count) {
      counts.push(count);
      return Array.from({ length: count }, (_, i) => ({ filename: `mural${committed.size + i + 1}.jpg` }));
    },
    async upload(photo, slot) { uploads.push([photo.id, slot.filename]); },
    async complete({ filenames, photoDates }) {
      finalized.push(filenames.length);
      assert.equal(photoDates.length, filenames.length);
      for (const filename of filenames) committed.add(filename);
    },
    save() {},
    onError(_slot, error) { throw error; },
  };
  return { checkpoint, committed, uploads, counts, finalized, dependencies };
}

test("a 22-photo cluster finalizes 20 before requesting the final 2", async () => {
  const f = fixture();
  assert.equal(await uploadAlbumBatches(photos, f.checkpoint, f.dependencies), 22);
  assert.deepEqual(f.counts, [20, 2]);
  assert.deepEqual(f.finalized, [20, 2]);
  assert.deepEqual(f.uploads, photos.map(({ id }) => [id, `mural${id}.jpg`]));
});

test("a lost completion response replays the saved filenames without uploading them twice", async () => {
  const f = fixture();
  let saved;
  const interrupted = {
    ...f.dependencies,
    save() { saved = structuredClone(f.checkpoint); },
    async complete(body) {
      await f.dependencies.complete(body);
      throw new Error("Connection lost");
    },
  };
  await assert.rejects(uploadAlbumBatches(photos, f.checkpoint, interrupted), /Connection lost/);
  assert.equal(saved.pending.length, 20);
  assert.equal(await uploadAlbumBatches(photos, saved, f.dependencies), 22);
  assert.deepEqual(f.counts, [20, 2]);
  assert.deepEqual(f.finalized, [20, 20, 2]);
  assert.equal(f.uploads.length, 22);
  assert.equal(f.committed.size, 22);
});

test("a short presign response is reported before attempting any upload", async () => {
  const f = fixture();
  await assert.rejects(uploadAlbumBatches(photos, f.checkpoint, {
    ...f.dependencies, presign: async () => [{ filename: "mural1.jpg" }],
  }), /Expected 20 upload slots, received 1/);
  assert.equal(f.uploads.length, 0);
});
