const playerCaptureStreams = new WeakMap<HTMLVideoElement, MediaStream>();

export function watchPlayerDetachment(video: HTMLVideoElement, onDetached: () => void): (() => void) | undefined {
  // The reusable audio source already reports removal to the active recording,
  // even after a screen recording switches to the broadcast original.
  if (playerCaptureStreams.has(video)) return;
  let parents: Node[] = [];
  let detachTimer = 0;
  const observer = new MutationObserver(() => {
    if (video.isConnected || !detachTimer) checkAttachment();
  });
  const disconnect = () => {
    window.clearTimeout(detachTimer);
    observer.disconnect();
    parents = [];
  };
  function checkAttachment() {
    if (video.isConnected) {
      window.clearTimeout(detachTimer);
      detachTimer = 0;
      const next: Node[] = [];
      for (let parent = video.parentNode; parent; parent = parent.parentNode) next.push(parent);
      if (next.length === parents.length && next.every((parent, index) => parent === parents[index])) return;
      observer.disconnect();
      next.forEach(parent => observer.observe(parent, { childList: true }));
      parents = next;
    } else if (!detachTimer) {
      // SPA layouts can temporarily remove the video before mounting a mini player.
      detachTimer = window.setTimeout(checkAttachment, 1000);
    } else {
      disconnect();
      onDetached();
    }
  }
  checkAttachment();
  return disconnect;
}

export function getVideoStream(video: HTMLVideoElement, onDetached: (video: HTMLVideoElement) => void): MediaStream | null {
  const source = video as HTMLVideoElement & { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream };
  let stream = playerCaptureStreams.get(video);
  if (!stream) {
    stream = source.captureStream?.() ?? source.mozCaptureStream?.();
    if (!stream) return null;
    const captured = stream;
    let released = false;
    // Chrome retains native captures on the player. Reuse one disabled audio source;
    // only per-recording clones output audio, and no original video is needed.
    const prepareTrack = (track: MediaStreamTrack) => {
      if (!captured.getTracks().includes(track)) return;
      if (released || track.kind === "video") {
        track.stop();
        captured.removeTrack(track);
      } else {
        track.enabled = false;
        for (const previous of captured.getAudioTracks()) {
          if (previous !== track) {
            previous.stop();
            captured.removeTrack(previous);
          }
        }
      }
    };
    captured.getTracks().forEach(prepareTrack);
    captured.addEventListener("addtrack", (event) => prepareTrack(event.track));
    watchPlayerDetachment(video, () => {
      released = true;
      playerCaptureStreams.delete(video);
      onDetached(video);
      captured.getTracks().forEach(prepareTrack);
    });
    playerCaptureStreams.set(video, captured);
  }
  return new MediaStream(stream.getAudioTracks().filter(track => track.readyState === "live").map(track => {
    const clone = track.clone();
    clone.enabled = true;
    return clone;
  }));
}
