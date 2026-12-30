type SeatStatus = "AVAILABLE" | "RESERVED" | "BOOKED";

type Seat = {
  label: string;
  status: SeatStatus;
  reservedUntil: Date | null;
};

function isSeatFree(seat: Seat, now: Date): boolean {
    if (seat.status === "BOOKED" )
        return false
    else if(seat.status ==="AVAILABLE" )
        return true
    return seat.reservedUntil !== null && seat.reservedUntil <= now;
}

const now = new Date("2026-12-29T18:05:00Z");
const past = new Date("2026-12-29T18:00:00Z");
const future = new Date("2026-12-29T18:10:00Z");

const seats: Seat[] = [
  { label: "A1", status: "AVAILABLE", reservedUntil: null },
  { label: "A2", status: "RESERVED", reservedUntil: future },
  { label: "A3", status: "RESERVED", reservedUntil: past },
  { label: "A4", status: "BOOKED", reservedUntil: null },
  { label: "A5", status: "RESERVED", reservedUntil: now },
];

for (const seat of seats) {
  console.log(seat.label, isSeatFree(seat, now));
}