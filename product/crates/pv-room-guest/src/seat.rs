use pv_core::room_policy::{ConversationLine, ROOM_MAX_REPLY_CHARS, SeatInit};

/// Abstraction over seat state execution so future isolation backends (e.g., Wasmtime or
/// microVM delegation) can plug in without changing supervisor or guest framing.
pub trait SeatRunner {
    fn init(&mut self, seats: [SeatInit; 2]) -> Result<(), ()>;
    fn next_turn_index(&self, turn: usize) -> Result<usize, ()>;
    fn record_reply(&mut self, turn: usize, text: String) -> Result<(), ()>;
    fn shutdown(&mut self);
}

#[derive(Default)]
struct SeatState {
    private_context: Option<SeatInit>,
    history: Vec<ConversationLine>,
}

impl Drop for SeatState {
    fn drop(&mut self) {
        self.private_context = None;
        self.history.clear();
    }
}

#[derive(Default)]
pub struct NativeSeatRunner {
    seats: Option<[SeatState; 2]>,
}

impl SeatRunner for NativeSeatRunner {
    fn init(&mut self, seats: [SeatInit; 2]) -> Result<(), ()> {
        if self.seats.is_some() {
            return Err(());
        }
        let [a, b] = seats;
        self.seats = Some([
            SeatState {
                private_context: Some(a),
                history: Vec::with_capacity(4),
            },
            SeatState {
                private_context: Some(b),
                history: Vec::with_capacity(4),
            },
        ]);
        Ok(())
    }

    fn next_turn_index(&self, turn: usize) -> Result<usize, ()> {
        let seats = self.seats.as_ref().ok_or(())?;
        let seat = &seats[turn % 2];
        if seat.private_context.is_none() {
            return Err(());
        }
        Ok(seat.history.len())
    }

    fn record_reply(&mut self, turn: usize, text: String) -> Result<(), ()> {
        if text.chars().count() > ROOM_MAX_REPLY_CHARS {
            return Err(());
        }
        let seats = self.seats.as_mut().ok_or(())?;
        let speaker = if turn.is_multiple_of(2) { "A" } else { "B" };
        for seat in seats.iter_mut() {
            seat.history.push(ConversationLine {
                speaker: speaker.to_string(),
                message: text.clone(),
            });
        }
        Ok(())
    }

    fn shutdown(&mut self) {
        self.seats = None;
    }
}
