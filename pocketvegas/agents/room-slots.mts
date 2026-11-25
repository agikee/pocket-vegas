import { reviewTimes } from './calendars.mts';
import { meetingHorizon, requireThat } from '../protocol.mts';

export const defaultQuestion = 'When can Maya and Alex meet for a 30-minute design review?';
export const roomWindow = 240_000;
export type RoomSlot = { id: string; start: string };
export type RoomRequest = { question: string; slots: RoomSlot[] };

const seeded = Object.entries(reviewTimes).map(([id, slot]) => ({
  id, start: new Date(`${slot.date}T${slot.start}:00-08:00`).toISOString(),
}));

export function roomSlots(starts: unknown, now = Date.now()): RoomSlot[] {
  requireThat(Array.isArray(starts) && starts.length >= 1 && starts.length <= 3, 400, 'choose_one_to_three_times');
  requireThat(new Set(starts).size === starts.length, 400, 'duplicate_time');
  return starts.map((start: unknown, index) => {
    requireThat(typeof start === 'string', 400, 'invalid_time');
    const time = Date.parse(start);
    requireThat(Number.isFinite(time) && new Date(time).toISOString() === start && time % 900_000 === 0,
      400, 'use_quarter_hour_times');
    requireThat(time > now + roomWindow + 60_000 && time <= now + meetingHorizon, 400, 'time_outside_window');
    return { id: seeded.find(slot => slot.start === start)?.id ?? `SLOT_${index + 1}`, start };
  });
}

export function liveRoomSlots(now = Date.now()): RoomSlot[] {
  if (Date.parse(seeded[0]!.start) > now + roomWindow + 60_000 && Date.parse(seeded[1]!.start) <= now + meetingHorizon) {
    return seeded.map(slot => ({ ...slot }));
  }
  const nextDay = Math.floor(now / 86_400_000) * 86_400_000 + 86_400_000;
  return roomSlots([18, 47].map(hour => new Date(nextDay + hour * 3_600_000).toISOString()), now);
}

export function roomRequest(raw?: unknown): RoomRequest {
  if (raw === undefined) return { question: defaultQuestion, slots: liveRoomSlots() };
  requireThat(raw && typeof raw === 'object' && Object.keys(raw).length === 2 && 'question' in raw &&
    typeof raw.question === 'string' && 'starts' in raw, 400, 'invalid_request');
  const question = raw.question.trim();
  requireThat(question.length > 0 && Buffer.byteLength(question) <= 1000, 400, 'invalid_question');
  return { question, slots: roomSlots(raw.starts) };
}
