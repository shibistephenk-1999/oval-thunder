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
    'Lights out at Oval Thunder. {leader} gets away first, while {local} starts P{pos} in the number {num}—frankly, mate, try not to bin it before Turn 1.',
    'And we are off. {players} are loose on the banking—I have already got the tow trucks on standby.',
    'Green flag. {local} rolls off P{pos} looking painfully optimistic. Let us see how long that front bumper survives.',
    'Off they go. {leader} leads the pack, and the rest of you lot look like you are trying to merge onto the M25 in the rain.',
  ],
  leadChange: [
    '{winner} just mugged {loser} for P1. Embarrassing, {loser}—were you having a little nap at the wheel?',
    'New leader! {winner} drives straight past {loser} like {loser} is stuck in a Tesco car park.',
    '{winner} snatches the lead from {loser}. Absolute violation, mate—{loser} did not even put up a fight.',
    '{winner} takes P1 in the number {num}. {loser}, hand your racing licence in at reception on your way out.',
  ],
  overtake: [
    '{passer} breezes past {passed} for P{pos}. Honestly, {passed}, my nan drives quicker to bingo.',
    'Brutal from {passer}, walking past {passed} into P{pos}. {passed} looks like they forgot where the throttle is.',
    '{passer} leaves {passed} for dead to take P{pos}. Bit tragic from {passed}, that.',
    'Clean mugging by {passer} on {passed} for P{pos}. {passed} is basically a mobile chicane out there.',
  ],
  wallHit: [
    'Oh dear. {driver} has absolutely stacked the number {num} into the concrete. Proper bin job, mate.',
    'Brilliant driving from {driver}, trying to drive straight through a solid steel wall at {mph} miles an hour. What a muppet.',
    '{driver} slams the barrier again. Somebody tell {driver} the track actually turns left.',
    'Absolute shocker from {driver}. That number {num} is heading straight for the scrapyard.',
    'Oh, what a disaster. {driver} just parked the car in the SAFER wall like a runaway shopping trolley.',
  ],
  carHit: [
    'Oi! {a} just clattered straight into {b} at {mph} miles an hour. Driving standards are in the absolute gutter today.',
    'Shocking stuff—{a} uses {b} as a brake pedal. Someone revoke {a} superlicence immediately.',
    '{a} and {b} banging doors like bumper cars at a seaside fairground. Grow up, lads.',
    'Heavy contact between {a} and {b}. Absolute carnage—zero talent, maximum ego.',
  ],
  heavyDamage: [
    'Look at the state of {driver} car. Pouring smoke, half the bonnet missing—put the poor thing out of its misery.',
    '{driver} is dragging a literal skip around the oval in the number {num}. Pit crew has already gone to the pub.',
    'Thick smoke from {driver}. Honestly, mate, that car has the aerodynamics of a garden shed now.',
  ],
  draft: [
    '{driver} is sitting right up {ahead} exhaust pipe at {mph} miles an hour—cheeky bit of tow, that.',
    '{driver} is leeching off {ahead} slipstream because they clearly have not got the pace on their own.',
    '{driver} tucked right behind {ahead}. Go on then, mate, actually do something with it.',
  ],
  closeBattle: [
    '{behind} is breathing down {ahead} neck for P{pos}. One of these two is definitely bottling it in the next corner.',
    'Right on the gearbox—{behind} versus {ahead} for P{pos}. Try not to take each other out like amateurs.',
    'Side by side between {ahead} and {behind}. Finally some proper racing instead of a Sunday parade.',
  ],
  lastPlaceRoast: [
    'Checking down in P{pos}, where {driver} is having an absolute mare. Are you even pressing the right pedal, mate?',
    'Meanwhile in P{pos}, {driver} is so far behind they are practically in a different postcode. Dreadful pace.',
    'Update from P{pos}: {driver} is putting on a masterclass in how to finish dead last. Painful to watch.',
  ],
  dominantLeader: [
    '{leader} is {gap} seconds clear out front. The rest of this grid should genuinely be ashamed of themselves.',
    '{leader} has completely humiliated the field—{gap} seconds ahead of {second}. Utterly one-sided.',
    'You could boil a kettle and make a cup of tea before {second} catches {leader}. {gap} seconds clear.',
  ],
  highSpeed: [
    '{driver} hits {mph} miles an hour in the number {num}. Fair play, mate, driving it like you nicked it.',
    '{mph} miles an hour from {driver} down the straight—actually looks awake for once.',
  ],
  whiteFlag: [
    'White flag, final lap. {leader} leads {second}. Do not bottle it on the last lap now.',
    'One lap left. {leader} out front with {second} chasing—let us see who chokes under pressure.',
  ],
  finishWin: [
    'Chequered flag! {winner} wins at Oval Thunder in the number {num}. Fair play, mate—absolutely schooled the lot of them.',
    'Job done! {winner} takes the win. Clinical drive while everyone else made a proper mess of it.',
  ],
  finishOther: [
    'Chequered flag. {winner} takes the win, and {local} limps home in P{pos}. Bit embarrassing, that—maybe stick to Mario Kart.',
    '{winner} wins it! {local} finishes P{pos}. Tragic effort, mate—blame the tyres and try again.',
  ],
  rocketHit: [
    'Direct hit! {shooter} just obliterated {victim} with a homing rocket. Absolutely filthy move, love to see it.',
    'Oh, brutal! {shooter} blows {victim} to bits on the straight. {victim} is having a right stinker now.',
    'Cheeky little rocket from {shooter} straight up {victim} rear bumper. Zero sportsmanship, ten out of ten entertainment.',
  ],
  repair: [
    '{driver} grabs a repair pad—miraculously unfrizzling that wreck of a car. Try not to bin it again in five seconds.',
    'Fresh bodywork for {driver} in the number {num}. Let us see how quickly they ruin it this time.',
  ],
  grassStuck: [
    'Caught red-handed! {driver} tried to cut across the infield grass and is completely beached. Press R, you cheeky cheat.',
    'Oh dear, {driver} is bogged down in the grass trying to take a shortcut. Proper embarrassing, mate—hit R.',
    '{driver} has parked the number {num} in the infield turf like a lawnmower. Stay on the tarmac next time.',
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
      const isFemale = /female|sonia|libby|hazel|susan|serena|kate|martha|stephanie|zira|samantha|victoria|karen|moira/i;
      // Strictly prioritize British Male voices (Chrome/Edge/Windows/macOS en-GB male)
      const britishMalePreferred = [
        /google uk english male/i,
        /microsoft ryan/i,
        /microsoft george/i,
        /microsoft thomas/i,
        /daniel/i,
        /arthur/i,
        /oliver/i,
        /alfie/i,
      ];
      for (const rx of britishMalePreferred) {
        const found = voices.find((v) => rx.test(v.name) && /en[-_]GB/i.test(v.lang) && !isFemale.test(v.name));
        if (found) {
          this._voice = found;
          return;
        }
      }
      // Fallback 1: any non-female en-GB voice
      const anyUkMale = voices.find((v) => /en[-_]GB/i.test(v.lang) && !isFemale.test(v.name));
      if (anyUkMale) {
        this._voice = anyUkMale;
        return;
      }
      // Fallback 2: any male English voice pitched down slightly (never pick a female voice!)
      const maleFallback = voices.find((v) => /(george|ryan|daniel|arthur|oliver|david|mark|guy|james|male)/i.test(v.name) && /^en/i.test(v.lang) && !isFemale.test(v.name));
      this._voice = maleFallback || voices.find((v) => /en[-_]GB/i.test(v.lang)) || voices.find((v) => /^en/i.test(v.lang)) || null;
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
        u.lang = 'en-GB';
        if (this._voice) u.voice = this._voice;
        // Dry, deep British male paddock broadcaster cadence
        u.rate = priority >= 3 ? 1.07 : 1.03;
        u.pitch = priority >= 3 ? 0.88 : 0.84;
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

  onGrassStuck(car) {
    if (!car) return;
    const tpl = pick(LINES.grassStuck, this._recent);
    this.say(fmt(tpl, {
      driver: cleanName(car.name),
      num: car.number || 24,
    }), 3, 2200);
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
