import { useCallback, useEffect, useRef, useState } from "react";

export type MediaFailureCode =
  | "denied"
  | "not-found"
  | "in-use"
  | "unsupported"
  | "unknown";

export interface MediaFailure {
  code: MediaFailureCode;
  message: string;
}

export interface MediaDeviceOptions {
  audioDeviceId: string | null;
  videoDeviceId: string | null;
}

export interface UseLocalMediaResult {
  status: "idle" | "requesting" | "ready";
  stream: MediaStream | null;
  audioError: MediaFailure | null;
  videoError: MediaFailure | null;
  audioDevices: MediaDeviceInfo[];
  videoDevices: MediaDeviceInfo[];
  audioDeviceId: string | null;
  videoDeviceId: string | null;
  micLevel: number;
  hasAudio: boolean;
  hasVideo: boolean;
  requestAccess: () => Promise<void>;
  selectAudioDevice: (deviceId: string) => Promise<void>;
  selectVideoDevice: (deviceId: string) => Promise<void>;
  stop: () => void;
  /** Hand the live stream to the call and stop tracking it here. */
  releaseStream: () => MediaStream | null;
}

function mapMediaError(error: unknown): MediaFailure {
  const name = error instanceof DOMException ? error.name : "";
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return {
        code: "denied",
        message:
          "Permission was blocked. Allow access from the browser's address bar, then try again.",
      };
    case "NotFoundError":
    case "OverconstrainedError":
      return {
        code: "not-found",
        message: "No matching device was found. Connect one or pick another device.",
      };
    case "NotReadableError":
    case "AbortError":
      return {
        code: "in-use",
        message:
          "The device is busy in another app or tab. Close it there, then try again.",
      };
    case "TypeError":
      return {
        code: "unsupported",
        message: "This browser does not expose camera or microphone access.",
      };
    default:
      return {
        code: "unknown",
        message: "The device could not be started. Check the connection and try again.",
      };
  }
}

function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((track) => track.stop());
}

function liveTracks(stream: MediaStream | null): MediaStreamTrack[] {
  return stream?.getTracks().filter((track) => track.readyState === "live") ?? [];
}

/**
 * Local camera and microphone access.
 *
 * `getUserMedia` only runs from `requestAccess()`, which must be called from a
 * user gesture. Mounting the hook never prompts. Tracks are stopped on unmount
 * unless `releaseStream()` hands them to the call first.
 */
export function useLocalMedia(): UseLocalMediaResult {
  const [status, setStatus] = useState<"idle" | "requesting" | "ready">("idle");
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [audioError, setAudioError] = useState<MediaFailure | null>(null);
  const [videoError, setVideoError] = useState<MediaFailure | null>(null);
  const [audioDevices, setAudioDevices] = useState<MediaDeviceInfo[]>([]);
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [audioDeviceId, setAudioDeviceId] = useState<string | null>(null);
  const [videoDeviceId, setVideoDeviceId] = useState<string | null>(null);
  const [micLevel, setMicLevel] = useState(0);

  const streamRef = useRef<MediaStream | null>(null);
  const audioIdRef = useRef<string | null>(null);
  const videoIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);

  const replaceStream = useCallback((next: MediaStream | null) => {
    streamRef.current = next;
    if (mountedRef.current) setStream(next);
  }, []);

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (!mountedRef.current) return;
      const audioTracks = devices.filter((device) => device.kind === "audioinput");
      const videoTracks = devices.filter((device) => device.kind === "videoinput");
      console.info(
        `[group-meetings][media] enumerated devices: audio=${audioTracks.length}, video=${videoTracks.length}`,
      );
      setAudioDevices(audioTracks);
      setVideoDevices(videoTracks);
    } catch {
      // Device labels and lists are an enhancement; the preview still works.
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      stopStream(streamRef.current);
      streamRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!navigator.mediaDevices?.addEventListener) return;
    const onChange = () => {
      void refreshDevices();
    };
    navigator.mediaDevices.addEventListener("devicechange", onChange);
    return () => navigator.mediaDevices.removeEventListener("devicechange", onChange);
  }, [refreshDevices]);

  const requestAccess = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus("ready");
      setAudioError({
        code: "unsupported",
        message: "This browser does not expose camera or microphone access.",
      });
      setVideoError({
        code: "unsupported",
        message: "This browser does not expose camera or microphone access.",
      });
      return;
    }

    const seq = ++requestSeqRef.current;
    setStatus("requesting");
    setAudioError(null);
    setVideoError(null);
    stopStream(streamRef.current);
    replaceStream(null);

    const collected = new MediaStream();
    let audioFailure: MediaFailure | null = null;
    let videoFailure: MediaFailure | null = null;

    const audioConstraints: MediaStreamConstraints["audio"] = audioIdRef.current
      ? { deviceId: { exact: audioIdRef.current } }
      : true;
    const videoConstraints: MediaStreamConstraints["video"] = videoIdRef.current
      ? { deviceId: { exact: videoIdRef.current } }
      : { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } };

    // Ask separately so a missing camera never hides a working microphone.
    try {
      const audioStream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: false,
      });
      audioStream.getAudioTracks().forEach((track) => collected.addTrack(track));
      const settings = audioStream.getAudioTracks()[0]?.getSettings();
      if (settings?.deviceId) {
        audioIdRef.current = settings.deviceId;
        if (mountedRef.current) setAudioDeviceId(settings.deviceId);
      }
    } catch (error) {
      audioFailure = mapMediaError(error);
      console.warn(
        `[group-meetings][media] audio access failed: ${audioFailure.code}`,
        error,
      );
    }

    try {
      const videoStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: videoConstraints,
      });
      videoStream.getVideoTracks().forEach((track) => collected.addTrack(track));
      const settings = videoStream.getVideoTracks()[0]?.getSettings();
      if (settings?.deviceId) {
        videoIdRef.current = settings.deviceId;
        if (mountedRef.current) setVideoDeviceId(settings.deviceId);
      }
    } catch (error) {
      videoFailure = mapMediaError(error);
      console.warn(
        `[group-meetings][media] video access failed: ${videoFailure.code}`,
        error,
      );
    }

    const stale = !mountedRef.current || seq !== requestSeqRef.current;
    if (stale) {
      stopStream(collected);
      return;
    }

    if (liveTracks(collected).length > 0) replaceStream(collected);
    setAudioError(audioFailure);
    setVideoError(videoFailure);
    setStatus("ready");
    await refreshDevices();
  }, [refreshDevices, replaceStream]);

  const swapTrack = useCallback(
    async (kind: "audio" | "video", deviceId: string) => {
      if (!navigator.mediaDevices?.getUserMedia) return;
      const seq = requestSeqRef.current;
      const constraints: MediaStreamConstraints =
        kind === "audio"
          ? { audio: { deviceId: { exact: deviceId } }, video: false }
          : {
              audio: false,
              video: {
                deviceId: { exact: deviceId },
                width: { ideal: 1280 },
                height: { ideal: 720 },
              },
            };

      try {
        const replacement = await navigator.mediaDevices.getUserMedia(constraints);
        if (!mountedRef.current || seq !== requestSeqRef.current) {
          stopStream(replacement);
          return;
        }
        const nextTrack = replacement.getTracks()[0];
        if (!nextTrack) {
          stopStream(replacement);
          return;
        }

        const current = streamRef.current ?? new MediaStream();
        current
          .getTracks()
          .filter((track) => track.kind === kind)
          .forEach((track) => {
            current.removeTrack(track);
            track.stop();
          });
        current.addTrack(nextTrack);
        replaceStream(new MediaStream(current.getTracks()));

        if (kind === "audio") {
          audioIdRef.current = deviceId;
          setAudioDeviceId(deviceId);
          setAudioError(null);
        } else {
          videoIdRef.current = deviceId;
          setVideoDeviceId(deviceId);
          setVideoError(null);
        }
      } catch (error) {
        if (!mountedRef.current) return;
        const failure = mapMediaError(error);
        if (kind === "audio") setAudioError(failure);
        else setVideoError(failure);
      }
    },
    [replaceStream],
  );

  const selectAudioDevice = useCallback(
    (deviceId: string) => swapTrack("audio", deviceId),
    [swapTrack],
  );
  const selectVideoDevice = useCallback(
    (deviceId: string) => swapTrack("video", deviceId),
    [swapTrack],
  );

  const stop = useCallback(() => {
    requestSeqRef.current += 1;
    stopStream(streamRef.current);
    replaceStream(null);
    setMicLevel(0);
    setStatus("idle");
  }, [replaceStream]);

  const releaseStream = useCallback(() => {
    const current = streamRef.current;
    streamRef.current = null;
    setStream(null);
    setMicLevel(0);
    return current;
  }, []);

  // Live microphone meter. Created only after access is granted.
  useEffect(() => {
    const audioTrack = stream?.getAudioTracks()[0];
    if (!audioTrack || audioTrack.readyState !== "live") {
      setMicLevel(0);
      return;
    }

    const AudioContextCtor =
      window.AudioContext ??
      (window as typeof window & { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioContextCtor) return;

    const context = new AudioContextCtor();
    const source = context.createMediaStreamSource(new MediaStream([audioTrack]));
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.6;
    source.connect(analyser);

    const samples = new Uint8Array(analyser.fftSize);
    let frame = 0;
    let cancelled = false;

    const tick = () => {
      if (cancelled) return;
      analyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) {
        const value = (sample - 128) / 128;
        sum += value * value;
      }
      const rms = Math.sqrt(sum / samples.length);
      setMicLevel(Math.min(1, rms * 4));
      frame = requestAnimationFrame(tick);
    };

    void context.resume().catch(() => {});
    tick();

    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      source.disconnect();
      analyser.disconnect();
      void context.close().catch(() => {});
    };
  }, [stream]);

  return {
    status,
    stream,
    audioError,
    videoError,
    audioDevices,
    videoDevices,
    audioDeviceId,
    videoDeviceId,
    micLevel,
    hasAudio: Boolean(stream?.getAudioTracks().some((track) => track.readyState === "live")),
    hasVideo: Boolean(stream?.getVideoTracks().some((track) => track.readyState === "live")),
    requestAccess,
    selectAudioDevice,
    selectVideoDevice,
    stop,
    releaseStream,
  };
}
