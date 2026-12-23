const MAX_UPLOAD_SLOTS = 20;

export async function uploadAlbumBatches(photos, checkpoint, { presign, upload, complete, save, onError }) {
  async function finishPending() {
    if (!checkpoint.pending?.length) return;
    const pending = checkpoint.pending;
    await complete({
      filenames: pending.map(photo => photo.filename),
      photoDates: pending.map(photo => photo.captureDate).filter(Boolean),
    });
    checkpoint.completed.push(...pending.map(photo => photo.id));
    delete checkpoint.pending;
    save();
  }

  // Persist the S3 receipt before finalizing so a lost API response can be retried.
  await finishPending();
  const completed = new Set(checkpoint.completed);
  const remaining = photos.filter(photo => !completed.has(photo.id));
  for (let offset = 0; offset < remaining.length; offset += MAX_UPLOAD_SLOTS) {
    const batch = remaining.slice(offset, offset + MAX_UPLOAD_SLOTS);
    const uploads = await presign(batch.length);
    if (!Array.isArray(uploads) || uploads.length !== batch.length || uploads.some(slot => !slot?.filename)) {
      throw new Error(`Expected ${batch.length} upload slots, received ${uploads?.length ?? 0}.`);
    }

    const pending = [];
    for (const [index, photo] of batch.entries()) {
      const slot = uploads[index];
      try {
        await upload(photo, slot);
        pending.push({ id: photo.id, filename: slot.filename, captureDate: photo.captureDate });
      } catch (error) {
        onError(slot, error);
      }
    }
    if (pending.length) {
      checkpoint.pending = pending;
      save();
      await finishPending();
    }
  }
  return photos.filter(photo => checkpoint.completed.includes(photo.id)).length;
}
