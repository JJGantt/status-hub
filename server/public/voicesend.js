// Leaf module: how long one voice clip's upload may take before the outbox gives it up as a network
// failure and keeps the clip to resend.
//
// Sized to the clip. Every clip goes through one serial outbox, so a request that hangs holds every clip
// behind it: a fixed bound long enough for a ten-minute dictation kept a 16 s command, and the one spoken
// after it, waiting minutes on a request the hub never saw. The bound is a 20 s floor, plus the upload at
// 64 kbps (a slow cellular link), plus a tenth of the recording for transcription, which runs before the
// hub answers.
export const VOICE_SEND_FLOOR_MS = 20000;
const BYTES_PER_MS = 8;            // 64 kbps
export function voiceSendMs(bytes, durS) {
  return Math.round(VOICE_SEND_FLOOR_MS + (bytes > 0 ? bytes / BYTES_PER_MS : 0) + (durS > 0 ? durS * 100 : 0));
}
