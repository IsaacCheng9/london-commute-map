//! Times every planned journey on many simulated days in one pass.
//!
//! Days differ only in how late each trip runs, so a trip that is as late on
//! several days calls everywhere at the same minutes on all of them. Go through
//! its calls once for those days together, with a byte for each day side by side
//! that the processor compares 16 at a time. That takes about a fifth of the
//! steps of going through every day on its own.

use super::{
    ALIGHT, BOARD, FINISH, FIRST_WALK, MAX_JOURNEY_MINS, MAX_LATE_HOME_MINS, MINUTE, Open,
    QueryMode, Run, SAME_STOP_BUS_TRANSFER_MINS, Search, UNREACHABLE, sub_mod,
};

/// Most days to time in one pass, as smaller passes were slower.
pub(crate) const DAYS: usize = 64;
/// One number for each day, such as how late a trip runs.
pub(crate) type EachDay = [u8; DAYS];
/// Stands for a trip that doesn't run, or for no arrival. Others are sooner.
pub(crate) const NEVER: u8 = u8::MAX;

/// Turn a delay in minutes into a byte. A train that is very late is no better
/// than a cancelled one.
pub(crate) fn pack_delay(mins: u16) -> u8 {
    if mins <= MAX_JOURNEY_MINS {
        mins as u8
    } else {
        NEVER
    }
}

/// Keep the sooner of each pair.
#[inline]
fn lower(old: &mut EachDay, new: &EachDay) {
    for (old, new) in old.iter_mut().zip(new) {
        *old = (*old).min(*new);
    }
}

/// Keep the sooner of each pair, except on days when `off` is [`NEVER`]. Return
/// whether any fell.
#[inline]
fn lower_on(old: &mut EachDay, new: &EachDay, off: &EachDay) -> bool {
    let mut changed = false;
    for ((old, new), off) in old.iter_mut().zip(new).zip(off) {
        let sooner = (*old).min(new | off);
        changed |= sooner != *old;
        *old = sooner;
    }
    changed
}

/// Keep the sooner of each pair, except on days when `off` is [`NEVER`].
#[inline]
fn lower_on_void(old: &mut EachDay, new: &EachDay, off: &EachDay) {
    for ((old, new), off) in old.iter_mut().zip(new).zip(off) {
        *old = (*old).min(new | off);
    }
}

/// The soonest arrival on each day, by the number of rides left. The last entry
/// allows the most, and a single entry stands for any number.
type Arrivals<const R: usize> = [EachDay; R];

/// How soon a stop reaches the workplace in the current minute.
///
/// Cache-line aligned so every `EachDay` starts on a 64-byte boundary for
/// aligned WASM `v128` loads and stores without cache-line splits.
#[repr(align(64))]
#[derive(Debug, Clone, Copy)]
struct Stop<const R: usize> {
    /// By boarding here, and by boarding a rail service here.
    board: Arrivals<R>,
    board_rail: Arrivals<R>,
    /// After alighting here, and after changing here from rail to rail. Changing
    /// between other services takes as long as some walks, so counts as one.
    onward: Arrivals<R>,
    onward_rail: Arrivals<R>,
}

/// Per-run simulated delays and riding arrivals stored side by side so the
/// minute loop touches one cache-line-aligned record per popped trip.
#[repr(align(64))]
#[derive(Debug, Clone, Copy)]
struct RunData<const R: usize> {
    delays: EachDay,
    riding: Arrivals<R>,
}

const _: () = assert!(std::mem::align_of::<Stop<1>>() == 64);
const _: () = assert!(std::mem::align_of::<RunData<1>>() == 64);

/// High bit of [`Rest::run`] marking a rail/tram trip (`kind == 0`).
const REST_IS_RAIL: u32 = 1 << 31;
/// Mask extracting the run index from [`Rest::run`].
const REST_RUN_MASK: u32 = !REST_IS_RAIL;

/// The rest of a trip's calls, on the days when it is equally late.
#[derive(Debug, Clone, Copy)]
struct Rest {
    /// Run index in the low 31 bits, with [`REST_IS_RAIL`] in bit 31.
    run: u32,
    /// Position of the next call, and how many are left.
    call: u32,
    left: u16,
    delay: u8,
}

/// A walk or wait to follow labels from stop `to`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Walk {
    to: u16,
    /// The list that keeps the labels, and their position in it.
    slot: u16,
    labels: u32,
}

/// Entries per 16 KiB chunk in [`WalkBuckets`] (`2048 * 8 B = 16 KiB`).
const WALK_CHUNK_LEN: usize = 2048;
/// Cap recycled chunks in [`WalkBuckets`] at 128 KiB so post-peak capacity
/// returns to the allocator without causing per-minute doubling churn.
const MAX_POOLED_WALK_CHUNKS: usize = 8;

const _: () = assert!(std::mem::size_of::<Walk>() * WALK_CHUNK_LEN == 16 * 1024);

/// Chunked minute wheel for queued walks that frees each bucket with `mem::take`
/// and recycles a small pool of fixed 16 KiB chunks.
#[derive(Debug)]
struct WalkBuckets {
    active: Vec<Vec<Walk>>,
    full: Vec<Vec<Vec<Walk>>>,
    pool: Vec<Vec<Walk>>,
    chunk_len: usize,
}

impl WalkBuckets {
    fn new(minutes: usize, chunk_len: usize) -> Self {
        Self {
            active: (0..minutes).map(|_| Vec::new()).collect(),
            full: (0..minutes).map(|_| Vec::new()).collect(),
            pool: Vec::new(),
            chunk_len,
        }
    }

    #[inline]
    fn push(&mut self, bucket: usize, walk: Walk) {
        let chunk = &mut self.active[bucket];
        if chunk.len() < chunk.capacity() {
            chunk.push(walk);
        } else {
            self.push_cold(bucket, walk);
        }
    }

    #[cold]
    #[inline(never)]
    fn push_cold(&mut self, bucket: usize, walk: Walk) {
        let mut fresh = self
            .pool
            .pop()
            .unwrap_or_else(|| Vec::with_capacity(self.chunk_len));
        fresh.push(walk);
        let prev = std::mem::replace(&mut self.active[bucket], fresh);
        if !prev.is_empty() {
            self.full[bucket].push(prev);
        }
    }

    #[inline]
    fn drain_bucket(&mut self, bucket: usize, mut f: impl FnMut(Walk)) {
        for mut chunk in std::mem::take(&mut self.full[bucket]) {
            for &walk in &chunk {
                f(walk);
            }
            chunk.clear();
            self.recycle(chunk);
        }
        let mut last = std::mem::take(&mut self.active[bucket]);
        for &walk in &last {
            f(walk);
        }
        last.clear();
        self.recycle(last);
    }

    #[inline]
    fn recycle(&mut self, chunk: Vec<Walk>) {
        if chunk.capacity() > 0 && self.pool.len() < MAX_POOLED_WALK_CHUNKS {
            self.pool.push(chunk);
        }
    }
}

impl Search<'_> {
    /// Time every planned journey on up to [`DAYS`] days, as minutes by stop and
    /// then by day. `delays` yields how late each of [`Self::used_trips`] runs.
    ///
    /// Never count less than planned. A late express could beat the slower
    /// train someone chose, but a bad day should not look better for it.
    pub(crate) fn time_days(
        &self,
        delays: impl ExactSizeIterator<Item = EachDay>,
    ) -> Vec<[u16; DAYS]> {
        let planned = self.leave.iter().zip(&self.arrive);
        let planned = planned.filter(|(at, _)| **at != UNREACHABLE);
        let soonest = planned.map(|(_, &arrive)| arrive).min().unwrap_or(0);
        // Hours of arrivals don't fit in a byte if someone's only train to work
        // arrives very early. Look again for the later ones.
        let latest = self.limit.saturating_sub(NEVER.into()) + 1;
        // Each entry of a packed label is for one more ride already taken.
        let entry = |labels: u64, taken: usize| (labels >> (48 - 16 * taken)) as u16;
        match &self.open {
            Open::AnyRides(open) => {
                self.time_with_runs(delays, soonest, latest, |stop| [open[stop]])
            }
            Open::UpTo(3, open) => self.time_with_runs(delays, soonest, latest, |stop| {
                [2, 1, 0].map(|taken| entry(open[stop], taken))
            }),
            Open::UpTo(_, open) => self.time_with_runs(delays, soonest, latest, |stop| {
                [1, 0].map(|taken| entry(open[stop], taken))
            }),
        }
    }

    /// Build [`RunData`] directly from `delays` without an intermediate copy,
    /// run the minute sweep (and a second pass when arrivals span over a byte),
    /// and convert the byte results to minutes.
    fn time_with_runs<const R: usize>(
        &self,
        delays: impl ExactSizeIterator<Item = EachDay>,
        soonest: u16,
        latest: u16,
        open: impl Fn(usize) -> [u16; R],
    ) -> Vec<[u16; DAYS]> {
        let never = [[NEVER; DAYS]; R];
        let mut runs: Vec<RunData<R>> = delays
            .map(|delays| RunData {
                delays,
                riding: never,
            })
            .collect();
        let first = self.sweep_days(soonest, &mut runs, &open);
        let second = if latest > soonest {
            for run in &mut runs {
                run.riding = never;
            }
            Some(self.sweep_days(latest, &mut runs, &open))
        } else {
            None
        };
        drop(runs);
        let mut mins: Vec<[u16; DAYS]> = first
            .into_iter()
            .enumerate()
            .map(|(stop, found)| found.map(|at| self.count_mins(stop, at, soonest)))
            .collect();
        if let Some(later) = second {
            for (stop, (mins, later)) in mins.iter_mut().zip(later).enumerate() {
                for (mins, at) in mins.iter_mut().zip(later) {
                    *mins = self.count_mins(stop, at, latest).min(*mins);
                }
            }
        }
        mins
    }

    /// Say what reaching the workplace at each minute counts as. On the way
    /// back, take the next minute when someone really left work, as the clock
    /// runs backwards.
    fn rank_ends(&self, zero: u16) -> Vec<u8> {
        let rank = |at: u16| u8::try_from(at.saturating_sub(zero)).unwrap_or(NEVER);
        if self.mode == QueryMode::ArriveBy {
            return (0..=self.limit).map(rank).collect();
        }
        let mut ends = vec![NEVER; usize::from(self.limit) + 1];
        for (&leave, &arrive) in self.leave.iter().zip(&self.arrive) {
            if leave != UNREACHABLE {
                ends[usize::from(arrive)] = rank(arrive);
            }
        }
        for at in (1..ends.len()).rev() {
            ends[at - 1] = ends[at - 1].min(ends[at]);
        }
        ends
    }

    /// Return the minute of a call by a trip this late, which is negative if it
    /// is before midnight.
    #[inline]
    fn minute(&self, call: usize, delay: u8) -> i32 {
        let at = i32::from(self.calls[call].at & MINUTE);
        match self.mode {
            QueryMode::ArriveBy => at + i32::from(delay),
            QueryMode::DepartAfter => at - i32::from(delay),
        }
    }

    /// List the calls of each trip that matter from minute `last` on, once for
    /// each delay it has, by the minute of the first one.
    fn queue_trips<const R: usize>(
        &self,
        last: u16,
        runs: &[RunData<R>],
        open: &[[u16; R]],
    ) -> Vec<Vec<Rest>> {
        debug_assert!(self.runs.len() < REST_IS_RAIL as usize);
        let mut queue = vec![Vec::new(); usize::from(self.limit) + 1];
        for (index, (&Run { start, kind, .. }, run_data)) in self.runs.iter().zip(runs).enumerate()
        {
            let rail_bit = if kind == 0 { REST_IS_RAIL } else { 0 };
            let mut seen = [false; NEVER as usize + 1];
            seen[usize::from(NEVER)] = true;
            for &delay in &run_data.delays {
                if std::mem::replace(&mut seen[usize::from(delay)], true) {
                    continue;
                }
                let mut calls = start as usize..self.end_of(index);
                while !calls.is_empty() && self.minute(calls.start, delay) > self.limit.into() {
                    calls.start += 1;
                }
                // Nobody rides on past the last call where they could board.
                while !calls.is_empty() && {
                    let open = open[usize::from(self.calls[calls.end - 1].stop)];
                    let at = self.minute(calls.end - 1, delay);
                    at < last.into() || open.iter().all(|&open| at < open.into())
                } {
                    calls.end -= 1;
                }
                if !calls.is_empty() {
                    queue[self.minute(calls.start, delay) as usize].push(Rest {
                        run: index as u32 | rail_bit,
                        call: calls.start as u32,
                        left: calls.len() as u16,
                        delay,
                    });
                }
            }
        }
        queue
    }

    /// Go through the calls of every day from the last minute to the first, as
    /// [`Self::sweep`] does for the timetable. `open` gives the first minute
    /// when boarding at a stop matters, by the number of rides left.
    fn sweep_days<const R: usize>(
        &self,
        zero: u16,
        runs: &mut [RunData<R>],
        open: impl Fn(usize) -> [u16; R],
    ) -> Vec<EachDay> {
        // Entries that leave a ride for after a change. A single one always does.
        let onward_rides = if R == 1 { 0..1 } else { 0..R - 1 };
        let num_stops = self.leave.len();
        let to_work = self.mode == QueryMode::ArriveBy;
        let open: Vec<[u16; R]> = (0..num_stops).map(open).collect();
        let ends = self.rank_ends(zero);
        let mut last = self.leave.iter().copied().min().unwrap_or(0);
        if !to_work {
            last = last.saturating_sub(MAX_LATE_HOME_MINS);
        }

        let mut queue = self.queue_trips(last, runs, &open);
        let never = [[NEVER; DAYS]; R];
        let blank = Stop {
            board: never,
            board_rail: never,
            onward: never,
            onward_rail: never,
        };
        let mut stops = vec![blank; num_stops];
        let mut found = vec![[NEVER; DAYS]; num_stops];
        // Note when people who left `stop` at minute `now` would arrive.
        let mut reached = |stop: usize, now: u16, labels: &EachDay| {
            let leave = self.leave[stop];
            if leave == UNREACHABLE {
                return;
            }
            if !to_work {
                // See whether people who left work as planned get home by now.
                let goal = ends[usize::from(self.arrive[stop])];
                let late = u8::try_from(leave.saturating_sub(now)).unwrap_or(NEVER);
                let is_late = labels.map(|at| if at <= goal { late } else { NEVER });
                lower(&mut found[stop], &is_late);
            } else if leave <= now {
                lower(&mut found[stop], labels);
            }
        };

        let walks_to = |stop: usize| {
            let (start, end) = (self.walk_starts[stop], self.walk_starts[stop + 1]);
            &self.walks[start as usize..end as usize]
        };
        // Walks by the minute when they start, and the labels they lead to by
        // the last minute that needs them, which saves memory. Both wrap round.
        let minutes = usize::from(self.max_walk) + 1;
        let mut walks = WalkBuckets::new(minutes, WALK_CHUNK_LEN);
        let mut kept: Vec<Vec<EachDay>> = vec![Vec::new(); minutes];
        // Stops with a sooner arrival this minute, then 1 for each of those, or
        // 3 if people could change there to reach it.
        let mut changed = vec![0u16; num_stops + 1];
        let mut num_changed = 0;
        let mut changes = vec![0u8; num_stops];
        for now in (last..=self.limit).rev() {
            let this_minute = usize::from(now) % minutes;
            walks.drain_bucket(this_minute, |Walk { to, slot, labels }| {
                let labels = &kept[usize::from(slot)][labels as usize..];
                let onward = &mut stops[usize::from(to)].onward;
                for (onward, labels) in onward[onward_rides.clone()].iter_mut().zip(labels) {
                    lower(onward, labels);
                }
            });
            kept[this_minute] = Vec::new();
            for mut rest in std::mem::take(&mut queue[usize::from(now)]) {
                let run = (rest.run & REST_RUN_MASK) as usize;
                let is_rail = rest.run & REST_IS_RAIL != 0;
                let run_data = &mut runs[run];
                let off = run_data
                    .delays
                    .map(|delay| if delay == rest.delay { 0 } else { NEVER });
                let riding = &mut run_data.riding;
                loop {
                    let call = self.calls[rest.call as usize];
                    let id = usize::from(call.stop);
                    let stop = &mut stops[id];
                    if call.at & BOARD != 0 {
                        let (mut sooner, mut sooner_change) = (false, false);
                        for ride in 0..R {
                            if now < open[id][ride] {
                                continue;
                            }
                            let riding = &riding[ride];
                            let mut fell = lower_on(&mut stop.board[ride], riding, &off);
                            if is_rail {
                                fell |= lower_on(&mut stop.board_rail[ride], riding, &off);
                            }
                            sooner |= fell;
                            if onward_rides.contains(&ride) {
                                sooner_change |= fell;
                            }
                        }
                        // Write the stop down either way, as guessing whether
                        // it changed would take longer.
                        let old = changes[id];
                        changes[id] |= u8::from(sooner) | (u8::from(sooner_change) << 1);
                        changed[num_changed] = call.stop;
                        num_changed += usize::from(changes[id] & !old & 1);
                    }
                    if call.at & ALIGHT != 0 {
                        for ride in onward_rides.clone() {
                            let riding = &mut riding[if R == 1 { ride } else { ride + 1 }];
                            lower_on_void(riding, &stop.onward[ride], &off);
                            if is_rail {
                                lower_on_void(riding, &stop.onward_rail[ride], &off);
                            }
                        }
                        if call.at & FINISH != 0 {
                            let done = now + self.finish[id];
                            let end = ends.get(usize::from(done)).copied().unwrap_or(NEVER);
                            for riding in riding.iter_mut() {
                                lower_on_void(riding, &[end; DAYS], &off);
                            }
                        }
                    }
                    rest.call += 1;
                    rest.left -= 1;
                    if rest.left == 0 {
                        break;
                    }
                    let next = self.minute(rest.call as usize, rest.delay) as u16;
                    if next != now {
                        queue[usize::from(next)].push(rest);
                        break;
                    }
                }
            }

            // Offer the sooner arrivals to people who walk here or change here.
            for &to in &changed[..std::mem::take(&mut num_changed)] {
                let id = usize::from(to);
                let can_change = std::mem::take(&mut changes[id]) > 1;
                let stop = &mut stops[id];
                stop.onward_rail = stop.board_rail;
                let arrivals = &stop.board[R - 1];
                reached(id, now, arrivals);
                let slot = sub_mod(this_minute, usize::from(self.longest[id]), minutes);
                let kept = &mut kept[slot];
                let (slot, labels) = (slot as u16, kept.len() as u32);
                if can_change {
                    kept.extend(&stop.board[onward_rides.clone()]);
                }
                let mut offer = |to: u16, mins: u16| {
                    if can_change && now >= last + mins {
                        walks.push(
                            sub_mod(this_minute, usize::from(mins), minutes),
                            Walk { to, slot, labels },
                        );
                    }
                };
                for &(from, kind, mins) in walks_to(id) {
                    // This minute's walks are done, so round up one of none.
                    let mins = u16::from(mins).max(1);
                    if kind != FIRST_WALK {
                        offer(from, mins);
                    } else if now >= last + mins {
                        // Only people who set off nearby can use this one.
                        reached(usize::from(from), now - mins, arrivals);
                    }
                }
                if self.kinds[id] != [false; 2] {
                    offer(to, SAME_STOP_BUS_TRANSFER_MINS);
                }
            }
        }
        found
    }

    /// Turn what was found for a stop on a simulated day into how long its
    /// planned journey takes. That is when people arrive at work, or on the way
    /// back, how much later than planned they get home.
    #[inline]
    fn count_mins(&self, stop: usize, found: u8, zero: u16) -> u16 {
        let (leave, arrive) = (self.leave[stop], self.arrive[stop]);
        if leave == UNREACHABLE {
            return UNREACHABLE;
        }
        let planned = arrive - leave;
        // Someone by work can walk there instead of waiting for a train.
        let no_ride = self.no_ride[stop];
        let late = if self.mode == QueryMode::DepartAfter {
            let late = u16::from(found).min(no_ride.saturating_sub(planned));
            return if late > MAX_LATE_HOME_MINS {
                UNREACHABLE
            } else {
                planned + late
            };
        } else if found == NEVER {
            UNREACHABLE
        } else {
            (zero + u16::from(found)).saturating_sub(leave)
        };
        match late.min(no_ride) {
            UNREACHABLE => UNREACHABLE,
            mins => mins.max(planned),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{DAYS, MAX_POOLED_WALK_CHUNKS, NEVER, WALK_CHUNK_LEN, Walk, WalkBuckets};
    use crate::fixtures::build_london_validation_fixture;
    use crate::monte_carlo::Xoshiro256StarStar;
    use crate::raptor::{CHOICE_MINS, QueryMode, RaptorQuery, Search, UNREACHABLE};

    #[test]
    fn walk_buckets_preserve_order_and_free_excess_chunks() {
        assert_eq!(std::mem::size_of::<Walk>() * WALK_CHUNK_LEN, 16 * 1024);
        let mut buckets = WalkBuckets::new(4, 8);

        // Draining an empty bucket must not populate the pool.
        let mut empty = Vec::new();
        buckets.drain_bucket(1, |walk| empty.push(walk));
        assert_eq!(empty, []);
        assert_eq!(buckets.pool.len(), 0);

        let first_batch: Vec<Walk> = (0..100u32)
            .map(|i| Walk {
                to: i as u16,
                slot: (i % 4) as u16,
                labels: i * 5,
            })
            .collect();
        for &walk in &first_batch {
            buckets.push(2, walk);
        }
        let mut seen = Vec::new();
        buckets.drain_bucket(2, |walk| seen.push(walk));
        assert_eq!(seen, first_batch);
        assert_eq!(buckets.active[2].capacity(), 0);
        assert_eq!(buckets.full[2].len(), 0);
        assert_eq!(buckets.pool.len(), MAX_POOLED_WALK_CHUNKS);
        assert!(buckets.pool.iter().all(Vec::is_empty));

        // Push a second batch using recycled chunks and prove they are cleared
        // and reused.
        let second_batch: Vec<Walk> = (200..220u32)
            .map(|i| Walk {
                to: i as u16,
                slot: (i % 4) as u16,
                labels: i * 3,
            })
            .collect();
        for &walk in &second_batch {
            buckets.push(3, walk);
        }
        assert_eq!(buckets.pool.len(), MAX_POOLED_WALK_CHUNKS - 3);
        let mut seen_second = Vec::new();
        buckets.drain_bucket(3, |walk| seen_second.push(walk));
        assert_eq!(seen_second, second_batch);
        assert_eq!(buckets.active[3].capacity(), 0);
        assert_eq!(buckets.full[3].len(), 0);
        assert_eq!(buckets.pool.len(), MAX_POOLED_WALK_CHUNKS);
    }

    #[test]
    fn each_day_gets_the_times_it_would_have_on_its_own() {
        let timetable = build_london_validation_fixture().timetable;
        let mut rng = Xoshiro256StarStar::seed_from_u64(5);
        let mut late = 0;
        for target in 0..timetable.num_stops() as u16 {
            let target = [target];
            for mode in [QueryMode::ArriveBy, QueryMode::DepartAfter] {
                let query = RaptorQuery {
                    mode,
                    max_rounds: 1 + rng.next_bounded_u16(4) as u8,
                    ..RaptorQuery::arrive_by(&target, 540, u8::MAX)
                };
                let (search, plan) = Search::plan(&timetable, &query, Some(CHOICE_MINS), true);
                let mut delays = vec![[0; DAYS]; search.runs.len()];
                for delay in delays.as_flattened_mut() {
                    // Cancel a sixth of the trips.
                    *delay = match rng.next_bounded_u16(30) {
                        mins @ 0..25 => mins as u8,
                        _ => NEVER,
                    };
                }
                let together = search.time_days(delays.iter().copied());
                for day in 0..DAYS {
                    let alone = search.time_days(delays.iter().map(|days| [days[day]; DAYS]));
                    for (stop, days) in together.iter().enumerate() {
                        assert_eq!(days[day], alone[stop][0], "stop {stop} on day {day}");
                        let planned = plan.durations[stop];
                        late += usize::from(planned != UNREACHABLE && days[day] > planned);
                    }
                }
            }
        }
        assert!(late > 1_000, "only {late} late journeys");
    }
}
