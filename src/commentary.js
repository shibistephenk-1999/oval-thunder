/**
 * commentary.js — Live Humorous Motorsport Broadcast Announcer for Oval Thunder.
 *
 * Calls out human players & friends by their real names and car numbers in real time:
 *   - Grid intro & Green Flag hype
 *   - Lead changes, overtakes, nose-to-tail battles & slingshot drafting
 *   - Wall slams, car-to-car door-banging & smoking heavily-damaged cars
 *   - Periodic funny banter (roasting last place, hyping runaway leaders, 200 MPH jokes)
 *   - White Flag & Checkered Flag victory calls
 *
 * Uses native Web Speech API (English announcer voice) + live Broadcast Booth ticker HUD.
 * Priority-gated with smart cooldowns so the booth stays lively and funny without spamming.
 */

function pick(list, lastUsedSet) {
  if (!list || list.length === 0) return '';
  const fresh = list.filter((s) => !lastUsedSet.has(s));
  const pool = fresh.length > 0 ? fresh : list;
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  lastUsedSet.add(chosen);
  if (lastUsedSet.size > 18) {
    const first = lastUsedSet.values().next().value;
    lastUsedSet.delete(first);
  }
  return chosen;
}

function cleanName(name) {
  const n = String(name || 'Driver').trim();
  return n.length > 0 ? n : 'Driver';
}

function fmt(tpl, vars) {
  return tpl.replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
}

const LINES = {
  greenFlag: [
    'GREEN FLAG AT OVAL THUNDER! {leader} leads the charge—let us see who actually remembers where the brake pedal is!',
    'BOOGITY BOOGITY, WE ARE RACING! {local} rolls off P{pos} in the number {num}—try not to sign the outside wall on Lap 1!',
    'PEDAL TO THE FLOOR! {players} are unleashed onto the high banks—hold onto your helmets, folks!',
    'AND WE ARE GREEN! {leader} gets the jump while {local} looks hungry in the number {num}!',
  ],
  leadChange: [
    'NEW LEADER! {winner} snatches P1 from {loser}! Somebody check {loser} mirrors, they might just be decorative!',
    'OH WHAT A MOVE! {winner} rockets past {loser} for the lead like they left the stove on at home!',
    '{winner} TAKES THE POINT! {loser} just got demoted to sightseeing in {winner} rearview mirror!',
    'LEAD CHANGE! {winner} in the number {num} muscles past {loser}—this crowd is losing its mind!',
  ],
  overtake: [
    'Smooth as butter! {passer} dives underneath {passed} to steal P{pos}!',
    '{passer} just mugged {passed} in broad daylight for P{pos}—{passed} is gonna need more right foot than that!',
    'Blink and you missed it! {passer} blows past {passed} into P{pos}!',
    'Textbook slingshot! {passer} leaves {passed} wondering if they accidentally shifted into reverse!',
  ],
  wallHit: [
    'WHOA! {driver} just introduced the number {num} to the SAFER barrier! That is going straight on the sponsor invoice!',
    'CRUNCH! {driver} is stress-testing the concrete wall—spoiler alert, folks, the wall is still undefeated!',
    '{driver} kisses the outside wall! Remember {driver}, the yellow line is on the LEFT!',
    'SPARKS FLYING! {driver} tried to park the number {num} on the wall at {mph} miles an hour!',
    'OOF! {driver} just donated half their right-side fenders to the track cleanup crew!',
  ],
  carHit: [
    'PAINT IS FLYING! {a} and {b} are trading doors at {mph} miles an hour—rubbing is racing, folks!',
    'OH! {a} just gave {b} the old chrome horn! Pretty sure {a} just got uninvited from dinner!',
    'BUMP AND RUN! {a} and {b} are trying to occupy the exact same square inch of asphalt!',
    'WHOA, DOOR TO DOOR! {a} leans right into {b}—somebody call their insurance agents!',
  ],
  heavyDamage: [
    'Smoke pouring out of {driver} hood! That car is held together by duct tape and pure optimism right now!',
    '{driver} crew chief is crying in the pit box—the number {num} looks like a crumpled soda can!',
    'Look at {driver} car—zero aerodynamics left, one hundred percent determination!',
  ],
  draft: [
    '{driver} is tucked right into {ahead} slipstream—practically reading {ahead} bumper stickers at {mph} miles an hour!',
    'SLINGSHOT ENGAGED! {driver} is sucking all the air off {ahead} spoiler—watch this pass coming up!',
    '{driver} is glued to {ahead} rear bumper—free horsepower courtesy of physics!',
  ],
  closeBattle: [
    'NOSE TO TAIL! {behind} and {ahead} are separated by less than half a second—you could throw a blanket over these two!',
    'HOLD YOUR BREATH! {behind} is all over {ahead} bumper battling for P{pos}!',
    'Side by side, wheel to wheel! {ahead} and {behind} are putting on an absolute clinic out there!',
  ],
  lastPlaceRoast: [
    'Meanwhile back in P{pos}, {driver} is enjoying a lovely Sunday scenic drive—somebody tell {driver} the green flag already dropped!',
    'Checking in on P{pos}: {driver} is thoughtfully letting everyone else go first. Very polite racing!',
    'Reports from P{pos}: {driver} has plenty of clean air back there—mostly because nobody else is in the same zip code!',
  ],
  dominantLeader: [
    '{leader} is in a completely different zip code right now—leading by {gap} seconds!',
    'Somebody send a search party—{leader} has checked out by {gap} seconds at the front!',
    '{leader} is cruising out front like they own the speedway, {gap} seconds clear of {second}!',
  ],
  highSpeed: [
    '{driver} is screaming down the straight at {mph} miles an hour! That is faster than a Friday afternoon commute home!',
    'LOOK AT THAT SPEED! {driver} hits {mph} miles an hour in the number {num}—pure superspeedway thunder!',
  ],
  whiteFlag: [
    'WHITE FLAG IN THE AIR! ONE LAP TO GO! {leader} leads {second}—time to hold your breath and floor it!',
    'FINAL LAP AT OVAL THUNDER! {leader} sees the white flag with {second} hunting them down—anything can happen now!',
  ],
  finishWin: [
    'CHECKERED FLAG! {winner} WINS AT OVAL THUNDER!! What a legendary drive—pop the confetti and wake the neighbors!',
    'VICTORY LANE BELONGS TO {winner} IN THE NUMBER {num}!! Absolute masterclass on the high banks!',
  ],
  finishOther: [
    'CHECKERED FLAG! {winner} takes the win! {local} brings it home in P{pos}—hey, at least the car still has most of its wheels!',
    'AND {winner} TAKES THE CHECKERED FLAG! {local} finishes P{pos}—time to blame the tires and demand a rematch!',
  ],
  rocketHit: [
    'KABOOM! {shooter} just launched a homing rocket straight into {victim} rear bumper! {victim} is limping down the track!',
    'OH NO! {shooter} blasts {victim} with a rocket! Somebody call the pit crew—{victim} is losing speed fast!',
    'DIRECT HIT! {shooter} sends a special delivery to {victim}—that definitely was NOT in the rulebook!',
  ],
  repair: [
    '{driver} scoops up a repair kit—good as brand new! Fresh paint, zero dents!',
    'PIT CREW MAGIC ON THE FLY! {driver} hits the repair pad and the number {num} is 100 percent fresh again!',
  ],
};

export class RaceCommentary {
  constructor() {
    this.enabled = true;
    this.muted = false;
    this.volume = 0.85;
    this._voice = null;
    this._recent = new Set();

    // Cooldown & pacing state
    this._lastSpeakAt = 0;
    this._lastPriority = 0;
    this._nextColorAt = 9.0;
    this._lastWallAt = 0;
    this._lastCarHitAt = 0;
    this._lastDraftAt = 0;
    this._lastOvertakeAt = 0;
    this._heavyDamageCalled = new Set();
    this._prevPositions = new Map();
    this._prevLeaderId = null;

    // Broadcast Booth ticker DOM elements
    this._boxEl = document.getElementById('hud-commentary');
    this._textEl = document.getElementById('hud-commentary-text');
    this._hideTimer = 0;
    this._duckCb = null;
    this._unduckTimer = 0;

    this._initVoices();
  }

  setDuckHandler(fn) {
    this._duckCb = typeof fn === 'function' ? fn : null;
  }

  _initVoices() {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const pickVoice = () => {
      const voices = window.speechSynthesis.getVoices() || [];
      if (!voices.length) return;
      // Prefer crisp energetic English announcer-style voices
      const preferred = [
        /google us english/i,
        /microsoft guy/i,
        /microsoft mark/i,
        /microsoft david/i,
        /daniel/i,
        /alex/i,
        /english.*united states/i,
      ];
      for (const rx of preferred) {
        const found = voices.find((v) => rx.test(v.name) && /^en/i.test(v.lang));
        if (found) {
          this._voice = found;
          return;
        }
      }
      this._voice = voices.find((v) => /^en-US/i.test(v.lang)) || voices.find((v) => /^en/i.test(v.lang)) || null;
    };
    pickVoice();
    window.speechSynthesis.addEventListener?.('voiceschanged', pickVoice);
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    if (!this.enabled) this.stop();
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    if (this.muted) this._cancelSpeech();
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1, Number(vol) || 0));
  }

  resetRace() {
    this.stop();
    this._lastSpeakAt = 0;
    this._lastPriority = 0;
    this._nextColorAt = 8.5;
    this._lastWallAt = 0;
    this._lastCarHitAt = 0;
    this._lastDraftAt = 0;
    this._lastOvertakeAt = 0;
    this._heavyDamageCalled.clear();
    this._prevPositions.clear();
    this._prevLeaderId = null;
  }

  stop() {
    this._cancelSpeech();
    this._hideTimer = 0;
    if (this._boxEl) this._boxEl.classList.add('hidden');
  }

  _cancelSpeech() {
    clearTimeout(this._unduckTimer);
    if (this._duckCb) this._duckCb(false);
    try {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    } catch (_) {
      // ignore
    }
  }

  /**
   * Speak & display a commentary callout.
   * priority: 1 = ambient banter, 2 = overtake/draft/damage, 3 = crash/lead change, 4 = start/white/checkered
   */
  say(text, priority = 2, minGapMs = 3600) {
    if (!this.enabled || !text) return false;
    const now = performance.now();
    const elapsed = now - this._lastSpeakAt;
    const speaking = typeof window !== 'undefined' && 'speechSynthesis' in window && window.speechSynthesis.speaking;

    if (priority < 4) {
      if (elapsed < minGapMs && priority <= this._lastPriority) return false;
      if (speaking && priority <= this._lastPriority) return false;
      if (elapsed < 1800) return false;
    }

    this._lastSpeakAt = now;
    this._lastPriority = priority;

    // Show live Broadcast Booth subtitle ticker
    if (this._boxEl && this._textEl) {
      this._textEl.textContent = text;
      this._boxEl.classList.remove('hidden');
      this._hideTimer = Math.min(7.5, Math.max(3.8, text.length * 0.055));
    }

    // Speak aloud at full clarity while ducking V8 engine audio underneath!
    if (!this.muted && this.volume > 0.02 && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
        clearTimeout(this._unduckTimer);
        const u = new SpeechSynthesisUtterance(text);
        u.lang = 'en-US';
        if (this._voice) u.voice = this._voice;
        u.rate = priority >= 3 ? 1.15 : 1.10;
        u.pitch = priority >= 3 ? 1.08 : 1.04;
        u.volume = 1.0;
        const releaseDuck = () => {
          clearTimeout(this._unduckTimer);
          if (this._duckCb) this._duckCb(false);
        };
        u.onstart = () => {
          if (this._duckCb) this._duckCb(true);
        };
        u.onend = releaseDuck;
        u.onerror = releaseDuck;
        if (this._duckCb) this._duckCb(true);
        // Failsafe unduck in case browser speechSynthesis misses onend
        this._unduckTimer = setTimeout(releaseDuck, Math.min(8500, Math.max(3200, text.length * 75)));
        window.speechSynthesis.speak(u);
      } catch (_) {
        if (this._duckCb) this._duckCb(false);
      }
    }
    return true;
  }

  onGreenFlag(standings, localCar, cars) {
    this.resetRace();
    const humans = (cars || []).filter((c) => !c.isAI);
    const leader = standings[0] || localCar;
    const local = localCar || leader;
    const playerNames = humans.length > 1
      ? humans.slice(0, 4).map((h) => cleanName(h.name)).join(', ')
      : cleanName(local?.name);
    const tpl = pick(LINES.greenFlag, this._recent);
    this.say(fmt(tpl, {
      leader: cleanName(leader?.name),
      local: cleanName(local?.name),
      pos: local ? local.position : 1,
      num: local ? local.number : 24,
      players: playerNames,
    }), 4, 0);
    // Snapshot initial running order
    for (const c of standings) this._prevPositions.set(c.id, c.position);
    this._prevLeaderId = leader ? leader.id : null;
  }

  onWallHit(car, strength) {
    if (!car || strength < 0.28) return;
    // Prioritize human players & friends (AI only if very big hit)
    if (car.isAI && strength < 0.72) return;
    const now = performance.now();
    if (now - this._lastWallAt < 5500) return;
    this._lastWallAt = now;
    const mph = Math.round(Math.abs(car.visual?.speed || 0) * 2.23694);
    const tpl = pick(LINES.wallHit, this._recent);
    this.say(fmt(tpl, {
      driver: cleanName(car.name),
      num: car.number || 24,
      mph: Math.max(60, mph),
    }), 3, 3200);
  }

  onCarHit(carA, carB, strength) {
    if (!carA || !carB || strength < 0.25) return;
    if (carA.isAI && carB.isAI) return; // Focus booth on human players & friends
    const now = performance.now();
    if (now - this._lastCarHitAt < 5500) return;
    this._lastCarHitAt = now;
    const mph = Math.round(Math.abs(carA.visual?.speed || 0) * 2.23694);
    const tpl = pick(LINES.carHit, this._recent);
    this.say(fmt(tpl, {
      a: cleanName(carA.name),
      b: cleanName(carB.name),
      mph: Math.max(70, mph),
    }), 3, 3200);
  }

  onWhiteFlag(standings) {
    const leader = standings[0];
    const second = standings[1];
    if (!leader) return;
    const tpl = pick(LINES.whiteFlag, this._recent);
    this.say(fmt(tpl, {
      leader: cleanName(leader.name),
      second: cleanName(second ? second.name : 'the pack'),
    }), 4, 0);
  }

  onFinish(standings, localCar) {
    const winner = standings[0] || localCar;
    if (!winner) return;
    const isLocalWin = localCar && winner.id === localCar.id;
    const tpl = pick(isLocalWin ? LINES.finishWin : LINES.finishOther, this._recent);
    this.say(fmt(tpl, {
      winner: cleanName(winner.name),
      num: winner.number || 24,
      local: cleanName(localCar ? localCar.name : winner.name),
      pos: localCar ? localCar.position : 1,
    }), 4, 0);
  }

  onRocketHit(shooter, victim) {
    if (!victim) return;
    const tpl = pick(LINES.rocketHit, this._recent);
    this.say(fmt(tpl, {
      shooter: cleanName(shooter ? shooter.name : 'Someone'),
      victim: cleanName(victim.name),
    }), 3, 2800);
  }

  onRepair(car) {
    if (!car || car.isAI) return;
    const tpl = pick(LINES.repair, this._recent);
    this.say(fmt(tpl, {
      driver: cleanName(car.name),
      num: car.number || 24,
    }), 2, 3200);
  }

  update(dt, ctx) {
    // Ticker hide timer
    if (this._hideTimer > 0) {
      this._hideTimer -= dt;
      if (this._hideTimer <= 0 && this._boxEl) {
        this._boxEl.classList.add('hidden');
      }
    }

    if (!this.enabled || !ctx || ctx.phase !== 'racing') return;
    const { standings, localCar, raceElapsed } = ctx;
    if (!standings || standings.length === 0 || raceElapsed < 4.5) return;

    const now = performance.now();

    // 1) Lead change detection
    const leader = standings[0];
    if (this._prevLeaderId && leader.id !== this._prevLeaderId) {
      const oldLeader = standings.find((c) => c.id === this._prevLeaderId);
      const tpl = pick(LINES.leadChange, this._recent);
      this.say(fmt(tpl, {
        winner: cleanName(leader.name),
        loser: cleanName(oldLeader ? oldLeader.name : 'the former leader'),
        num: leader.number || 24,
      }), 3, 3500);
    }
    this._prevLeaderId = leader.id;

    // 2) Human / friend overtake detection
    if (now - this._lastOvertakeAt > 6500) {
      for (let i = 0; i < standings.length; i++) {
        const c = standings[i];
        const prevPos = this._prevPositions.get(c.id);
        if (!c.isAI && prevPos !== undefined && c.position < prevPos && i + 1 < standings.length) {
          const passed = standings[i + 1];
          const tpl = pick(LINES.overtake, this._recent);
          if (this.say(fmt(tpl, {
            passer: cleanName(c.name),
            passed: cleanName(passed.name),
            pos: c.position,
          }), 2, 4200)) {
            this._lastOvertakeAt = now;
            break;
          }
        }
      }
    }
    for (let i = 0; i < standings.length; i++) {
      this._prevPositions.set(standings[i].id, standings[i].position);
    }

    // 3) Heavy damage callout (once per human car)
    for (let i = 0; i < standings.length; i++) {
      const c = standings[i];
      if (!c.isAI && (c.visual?.damage || 0) >= 0.65 && !this._heavyDamageCalled.has(c.id)) {
        this._heavyDamageCalled.add(c.id);
        const tpl = pick(LINES.heavyDamage, this._recent);
        this.say(fmt(tpl, { driver: cleanName(c.name), num: c.number || 24 }), 2, 3500);
        break;
      }
    }

    // 4) Strong slipstream draft callout for local player
    if (localCar && (localCar.draft || 0) > 0.72 && now - this._lastDraftAt > 14000) {
      const idx = standings.indexOf(localCar);
      const ahead = idx > 0 ? standings[idx - 1] : null;
      if (ahead && localCar.gapAhead < 0.7) {
        const mph = Math.round(Math.abs(localCar.visual?.speed || 0) * 2.23694);
        const tpl = pick(LINES.draft, this._recent);
        if (this.say(fmt(tpl, {
          driver: cleanName(localCar.name),
          ahead: cleanName(ahead.name),
          mph: Math.max(150, mph),
        }), 2, 4500)) {
          this._lastDraftAt = now;
        }
      }
    }

    // 5) Periodic lively color commentary every ~10–13s so the race never goes quiet!
    if (raceElapsed >= this._nextColorAt) {
      this._nextColorAt = raceElapsed + 10.5 + Math.random() * 3.5;
      this._emitColorBanter(standings, localCar);
    }
  }

  _emitColorBanter(standings, localCar) {
    const humans = standings.filter((c) => !c.isAI);
    const candidates = [];

    // Close battle involving a human player
    for (let i = 1; i < standings.length; i++) {
      const b = standings[i];
      const a = standings[i - 1];
      if ((!a.isAI || !b.isAI) && b.gapAhead > 0.02 && b.gapAhead < 0.55) {
        candidates.push(() => fmt(pick(LINES.closeBattle, this._recent), {
          behind: cleanName(b.name),
          ahead: cleanName(a.name),
          pos: a.position,
        }));
        break;
      }
    }

    // Roast whoever is in last place (especially funny if it's a human friend!)
    const last = standings[standings.length - 1];
    const lastHuman = humans.length > 0 ? humans[humans.length - 1] : last;
    if (lastHuman && lastHuman.position >= Math.max(3, Math.floor(standings.length * 0.65))) {
      candidates.push(() => fmt(pick(LINES.lastPlaceRoast, this._recent), {
        driver: cleanName(lastHuman.name),
        pos: lastHuman.position,
      }));
    }

    // Runaway leader
    if (standings.length >= 2 && standings[1].gapToLeader >= 2.2) {
      candidates.push(() => fmt(pick(LINES.dominantLeader, this._recent), {
        leader: cleanName(standings[0].name),
        second: cleanName(standings[1].name),
        gap: standings[1].gapToLeader.toFixed(1),
      }));
    }

    // High-speed hype on local player or fastest human
    const speedHero = localCar || humans[0] || standings[0];
    const mph = Math.round(Math.abs(speedHero?.visual?.speed || 0) * 2.23694);
    if (speedHero && mph >= 182) {
      candidates.push(() => fmt(pick(LINES.highSpeed, this._recent), {
        driver: cleanName(speedHero.name),
        num: speedHero.number || 24,
        mph,
      }));
    }

    if (candidates.length > 0) {
      const fn = candidates[Math.floor(Math.random() * candidates.length)];
      this.say(fn(), 1, 5000);
    }
  }
}
