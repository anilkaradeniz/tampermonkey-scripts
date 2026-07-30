// ==UserScript==
// @name         NitroClash — Advanced Train Mode
// @namespace    nc-train-advanced
// @version      0.4.3
// @description  Hotkeys for the client-side train sandbox: place the ball, aim + set launch speed, replay the shot, place the headless opponent, mirror the setup across the field center (M), update parameters — speed/angle randomization, randomized launch-delay window, shot timer, goal explosion on/off, hide arrows in play (G). Collapsible hotkey overlay. With hide arrows in play on, E drops the placement decals at half the minimum launch delay (immediately when no player launch is armed) so the launch runs on a bare field; any trainer hotkey except Q brings them back. Goals past the goal lines trigger the game's native goal explosion with a physical pushback (ball removed until the next E; no reset, the sandbox idles) — unless goal explosion is switched off, which lets the ball play on past the lines. The shot timer pops the ball where it is after the launch: fragments burst and it explodes at 1/3 strength.
// @author       parasetanol
// @match        *://nitroclash.io/*
// @match        *://www.nitroclash.io/*
// @run-at       document-start
// @grant        none
// @updateURL    https://github.com/anilkaradeniz/tampermonkey-scripts/raw/refs/heads/master/nc-train-advanced.user.js
// @downloadURL  https://github.com/anilkaradeniz/tampermonkey-scripts/raw/refs/heads/master/nc-train-advanced.user.js
// ==/UserScript==

(function () {
  "use strict";

  // ===================== TUNABLES — EDIT HERE =====================
  const SPEED_DIVISOR = 0.4; // launch speed = distance(ballPos, mouse) / this
  const FIELD_CENTER_X = 50; // field spans X=0..100 (goals); M mirrors the setup across this vertical line
  // When a player launch (T) is armed, ALL launches on E are delayed by a
  // uniform random draw from [min, max] ms, re-rolled every E. Equal min/max =
  // a fixed delay. Both are part of a shared code.
  let launchDelayMinMs = 1000;
  let launchDelayMaxMs = 1000;
  // Shot timer: ms from the moment the launch fires until the ball pops (0 =
  // off). Also part of a shared code.
  let shotTimerMs = 0;
  const PLAYER_BRAKE_STRENGTH = 0.005; // game's brake counter-impulse factor (×1.5 in boosted modes); stationary opponents hold brake with this
  const GHOST_BALL_COLOR = 0x33ccff;
  const PLAYER_GHOST_COLOR = 0x66ff66;
  const ARROW_COLOR = 0xffcc00;
  const OPP_GHOST_COLOR = 0xff5555;
  const ARMED_BALL_COLOR = 0x33ccff;
  const ARMED_PLAYER_COLOR = 0x66ff66;
  const ARMED_ARROW_COLOR = 0xffcc00;
  const LINE_W = 0.2; // world-unit line width for arrows
  const ARROW_HEAD_LEN = 0.9; // world units
  // Variance cone: drawn thinner and dimmer than its aim arrow so the arrow
  // stays the primary mark. Arcs are polylines subdivided to at most this much
  // sweep per segment, so a wide cone stays as smooth as a narrow one.
  const CONE_WIDTH_SCALE = 0.6;
  const CONE_ALPHA_SCALE = 0.55;
  const CONE_ARC_STEP = 6 * (Math.PI / 180);
  const OVERLAY_START_COLLAPSED = false;
  // Goal detection: the ball counts as in-goal past these X thresholds. The
  // game's native goal explosion plays and the ball is removed (sprite hidden,
  // body deactivated) — no kickoff/reset, the sandbox idles. E brings the ball
  // back (at the armed position, else at field center). The G panel's goal
  // explosion toggle gates all of it.
  const GOAL_LINE_RIGHT_X = 91.3; // red goal (right side): goal when ball_x >= this
  const GOAL_LINE_LEFT_X = 8.7; // blue goal (left side): goal when ball_x <= this
  const FIELD_CENTER_Y = 28.125; // field vertical center (world is 100×56.25)
  // Goal explosion pushback: radial impulse on every dynamic body, falling off
  // linearly from FORCE at the explosion center to 0 at RADIUS. Player mass is
  // ≈ 0.077 (density 0.05, r 0.7), so Δv at the center ≈ FORCE / 0.077 u/s.
  const GOAL_EXPLOSION_FORCE = 2;
  const GOAL_EXPLOSION_RADIUS = 16; // world units
  // Shot-timer pop: same fragment burst + ball removal as a goal, but the
  // impulse uses the goal constants scaled by this. No camera shake and no
  // goal flash — a pop is not a goal and can happen anywhere on the field.
  const POP_EXPLOSION_SCALE = 1 / 3;
  // The game draws its ball sprite 2·BALL_RADIUS·1.1 wide (and square); player
  // sprites use PLAYER_RADIUS. That size is how findBallSprite() picks the ball
  // out of the display tree.
  const BALL_SPRITE_SCALE = 1.1;
  // ================================================================

  const LOG = "[NC-Train]";
  const log = (...a) => console.log(LOG, ...a);

  // ============================================================
  // State
  // ============================================================
  const State = {
    IDLE: "IDLE",
    PLACING_BALL: "PLACING_BALL",
    AIMING: "AIMING",
    PLACING_PLAYER: "PLACING_PLAYER",
    AIMING_PLAYER: "AIMING_PLAYER",
    PLACING_OPP: "PLACING_OPP",
    AIMING_OPP: "AIMING_OPP",
    SETTINGS: "SETTINGS",
  };
  let state = State.IDLE;

  // Shot randomization (G menu). Variance V => launch offset drawn uniformly
  // from [-V, +V], re-rolled on every E. Speed in km/h (1 unit = 5 km/h,
  // i.e. 1 world-unit/sec ~= 5 km/h); angle in degrees. 0 = no randomization.
  let ballSpeedVarKmh = 0;
  let ballAngleVarDeg = 0;
  let playerSpeedVarKmh = 0;
  let playerAngleVarDeg = 0;
  const KMH_PER_WORLD_SPEED = 5; // 1 world-unit/sec ~= 5 km/h
  // Hard ceiling on the angle fields: ±180° already sweeps every direction, so
  // anything past it only wraps back over the same cone.
  const MAX_ANGLE_VAR_DEG = 180;

  // Goal explosion toggle (G menu). Off = the goal lines are ignored entirely:
  // the ball plays on past them, nothing bursts and nothing leaves play. The
  // shot-timer pop is independent and still fires.
  let goalExplosionEnabled = true;

  // Hide-arrows-in-play toggle (G menu). On = every E suppresses the persistent
  // decals (armed ball, player launch, opponent markers) partway through the
  // pre-launch delay, so the launch happens with a bare field. Any trainer
  // hotkey except Q brings them back.
  let hideArrowsInPlay = false;

  let ballBody = null;
  let localPlayerBody = null;
  let opponentBody = null;
  let taggedWorld = null;

  let ballRadius = 0.5;
  let playerRadius = 0.7;

  // Placement scratch
  let placedBallPos = null; // {x,y} set by click 1 of R
  let placedPlayerPos = null; // {x,y} set by click 1 of T
  let placedOppPos = null; // {x,y} set by a SHIFT-click in PLACING_OPP (aim step)
  let shiftHeld = false;

  // Armed shot (persists until re-armed): {ballPos:{x,y}, vel:{x,y}, aimTo:{x,y}}
  let armedShot = null;
  // Armed player launch (persists): {ballPos:{x,y}, vel:{x,y}, aimTo:{x,y}}
  let playerShot = null;
  // Opponent placement markers (persist): [{x,y}] for a stationary opponent, or
  // [{x,y, vel:{x,y}, aimTo:{x,y}}] for a launched one (SHIFT-click aim). Every
  // marker gets a synthetic body + player-R sprite, rebuilt on every E; the
  // game's native opponent (fe[1]) is left parked and unused.
  let oppMarkers = [];
  // Spawned opponents: [{ body, sprite, brake, launchVel }]. brake=true holds
  // position (stationary); launchVel!=null fires that velocity at launch time
  // and the body coasts (never brakes).
  let spawnedOpponents = [];
  // Pending delayed ball-launch timer id
  let ballLaunchTimer = null;
  // Pending shot-timer id: pops the ball shotTimerMs after the launch fired
  let shotPopTimer = null;
  // While true, the local player is pinned still (during the pre-launch delay)
  let launchPending = false;
  // While true, redraw skips the persistent decal layer (see hideArrowsInPlay)
  let decalsHidden = false;
  // Pending id of the timer that sets decalsHidden
  let hideDecalsTimer = null;
  const OPP_REMOVE_RADIUS_FACTOR = 1.2; // click within this * playerRadius removes a marker

  // Mouse in client (viewport) pixels
  let mouseClientX = 0;
  let mouseClientY = 0;

  // ============================================================
  // Planck world capture (wrap World.prototype.step) + per-step pin
  // ============================================================
  let planckWorld = null;
  let planckHooked = false;

  function hookPlanck() {
    if (planckHooked) return;
    if (typeof window.planck === "undefined") {
      setTimeout(hookPlanck, 300);
      return;
    }
    const origStep = window.planck.World.prototype.step;
    window.planck.World.prototype.step = function (...args) {
      if (planckWorld !== this) {
        planckWorld = this;
        taggedWorld = null; // force re-tag against the new world
        // Old spawned bodies/sprites belonged to the previous world/stage.
        spawnedOpponents = [];
        resetGoalState();
        showDecals(); // a hide pending from the old world must not fire here
        log("captured planck World");
      }
      // Pin the local player still during the R flow. Runs after the game has
      // applied this tick's input impulses in its own loop, so zeroing here
      // wipes any motion before the world integrates it.
      if ((state !== State.IDLE || launchPending) && localPlayerBody) {
        localPlayerBody.setLinearVelocity(window.planck.Vec2(0, 0));
        localPlayerBody.setAngularVelocity(0);
      }
      // During the pre-launch delay, launched opponents are pinned still too, so
      // everything fires from rest on the same tick (mirrors the player pin).
      if (launchPending) {
        for (const o of spawnedOpponents) {
          if (!o.body || !o.launchVel) continue;
          o.body.setLinearVelocity(window.planck.Vec2(0, 0));
          o.body.setAngularVelocity(0);
        }
      }
      // Stationary opponents hold brake like the native opponent (fe[1]): each
      // step, apply a counter-impulse of PLAYER_BRAKE_STRENGTH × current
      // velocity at the center of mass — the same brake the game runs on braked
      // players. Bleeds off speed (~8.5%/frame) instead of snapping. Launched
      // opponents (brake=false) coast instead.
      for (const o of spawnedOpponents) {
        if (!o.body || !o.brake) continue;
        const brake = new window.planck.Vec2(o.body.getLinearVelocity());
        brake.mul(PLAYER_BRAKE_STRENGTH).mul(-1);
        o.body.applyLinearImpulse(brake, o.body.getPosition(), true);
      }
      const stepResult = origStep.apply(this, args);
      checkGoal();
      return stepResult;
    };
    planckHooked = true;
    log("planck hooked");
  }

  // ============================================================
  // PIXI capture (stage + renderer) + game-world container lookup
  // ============================================================
  let pixiStage = null;
  let pixiRenderer = null;
  let gameWorldContainer = null;
  let pixiHooked = false;

  function hookPIXI() {
    if (pixiHooked) return;
    if (typeof window.PIXI === "undefined") {
      setTimeout(hookPIXI, 300);
      return;
    }
    const protos = [
      PIXI.WebGLRenderer && PIXI.WebGLRenderer.prototype,
      PIXI.CanvasRenderer && PIXI.CanvasRenderer.prototype,
    ].filter(Boolean);

    for (const proto of protos) {
      const origRender = proto.render;
      proto.render = function (stage, ...args) {
        pixiRenderer = this;
        if (stage && stage !== pixiStage) {
          pixiStage = stage;
          gameWorldContainer = null;
          log("captured PIXI stage");
        }
        // Goal screen shake, same curve as the game's: 30·cos(4·2π·t)·(1−t)
        // pixels on the camera's x for 1s. The game re-sets the camera
        // transform before every draw, so offset here and restore after.
        const shake = goalShakeOffset();
        if (shake && stage === pixiStage) stage.position.x += shake;
        const out = origRender.call(this, stage, ...args);
        if (shake && stage === pixiStage) stage.position.x -= shake;
        return out;
      };
    }
    pixiHooked = true;
    log("PIXI hooked");
  }

  // Locate the container whose local coordinate system equals planck world
  // units — a child sits at (roughly) the ball's world position.
  function findGameWorldContainer() {
    if (gameWorldContainer && gameWorldContainer.parent)
      return gameWorldContainer;
    gameWorldContainer = null;
    if (!pixiStage || !planckWorld || !ballBody) return null;

    const bp = ballBody.getPosition();
    const queue = [pixiStage];
    while (queue.length) {
      const node = queue.shift();
      if (!node.children) continue;
      for (const child of node.children) {
        if (
          child.visible !== false &&
          typeof child.x === "number" &&
          Math.abs(child.x - bp.x) < 2 &&
          Math.abs(child.y - bp.y) < 2
        ) {
          gameWorldContainer = node;
          return gameWorldContainer;
        }
        if (child.children && child.children.length) queue.push(child);
      }
    }
    return null;
  }

  // ============================================================
  // Opponent sprites (built from the game's own player texture)
  // ============================================================
  // The game keeps all textures in one spritesheet resource keyed by name
  // (same source nc-skinner.user.js swaps). "player-R" is the red opponent;
  // reading it directly avoids hunting the PIXI tree and inherits any active
  // skin for free.
  function getSheetTexture(name) {
    if (typeof PIXI === "undefined" || !PIXI.loader || !PIXI.loader.resources)
      return null;
    const sheet = PIXI.loader.resources["img/spritesheet4.json"];
    const tex = sheet && sheet.textures && sheet.textures[name];
    return tex && tex.valid ? tex : null;
  }

  function getOpponentTexture() {
    return getSheetTexture("player-R");
  }

  function destroySpawnedOpponents() {
    for (const o of spawnedOpponents) {
      if (o.sprite && o.sprite.parent) o.sprite.parent.removeChild(o.sprite);
      if (o.sprite) o.sprite.destroy();
      if (o.body && planckWorld && bodyInWorld(o.body))
        planckWorld.destroyBody(o.body);
    }
    spawnedOpponents = [];
  }

  function spawnOpponentBody(marker) {
    const P = window.planck;
    const b = planckWorld.createBody({
      type: P.Body.DYNAMIC,
      angularDamping: 0.5,
      position: P.Vec2(marker.x, marker.y),
    });
    b.createFixture(new P.Circle(playerRadius), {
      density: 0.05,
      friction: 0.4,
      restitution: 0.8,
    });
    let sprite = null;
    const texture = getOpponentTexture();
    const layer = findGameWorldContainer();
    if (texture && layer) {
      sprite = new PIXI.Sprite(texture);
      sprite.anchor.set(0.5);
      // Match the native player's on-field size (diameter = 2·playerRadius).
      sprite.width = sprite.height = playerRadius * 2;
      layer.addChild(sprite);
    }
    // Launched opponents coast (no brake); stationary ones hold position.
    const launchVel = marker.vel ? { x: marker.vel.x, y: marker.vel.y } : null;
    return { body: b, sprite, brake: !launchVel, launchVel };
  }

  // Keep each opponent sprite locked to its body every frame.
  function updateSpawnedSprites() {
    for (const o of spawnedOpponents) {
      if (!o.sprite || !o.body) continue;
      const p = o.body.getPosition();
      o.sprite.position.set(p.x, p.y);
      o.sprite.rotation = o.body.getAngle();
    }
  }

  // ============================================================
  // Body classification / tagging
  // ============================================================
  function tagBodies() {
    if (!planckWorld) return;
    // Re-tag if never tagged, world changed, or a tagged body vanished.
    const stillValid =
      taggedWorld === planckWorld &&
      ballBody &&
      localPlayerBody &&
      opponentBody &&
      bodyInWorld(ballBody) &&
      bodyInWorld(localPlayerBody) &&
      bodyInWorld(opponentBody);
    if (stillValid) return;

    const circles = [];
    for (let b = planckWorld.getBodyList(); b; b = b.getNext()) {
      if (!b.isDynamic()) continue;
      const f = b.getFixtureList();
      if (!f) continue;
      const s = f.getShape();
      if (!s || s.getType() !== "circle") continue;
      circles.push({ body: b, r: s.getRadius() });
    }
    if (circles.length < 3) return; // sandbox not ready (2 players + 1 ball)

    // Majority radius = players; the odd one out = ball.
    const counts = {};
    for (const c of circles) {
      const k = c.r.toFixed(5);
      counts[k] = (counts[k] || 0) + 1;
    }
    let pKey = null,
      max = 0;
    for (const k in counts)
      if (counts[k] > max) {
        max = counts[k];
        pKey = k;
      }
    const pR = parseFloat(pKey);

    const players = [];
    let ball = null;
    for (const c of circles) {
      if (Math.abs(c.r - pR) < 0.001) players.push(c);
      else ball = c;
    }
    if (!ball || players.length < 2) return;

    ballBody = ball.body;
    ballRadius = ball.r;
    playerRadius = pR;

    // Opponent spawns on the right (~0.97·W); local player on the left.
    players.sort((a, b) => a.body.getPosition().x - b.body.getPosition().x);
    localPlayerBody = players[0].body;
    opponentBody = players[players.length - 1].body;
    taggedWorld = planckWorld;
    log("tagged bodies", { ballRadius, playerRadius });
  }

  function bodyInWorld(target) {
    for (let b = planckWorld.getBodyList(); b; b = b.getNext())
      if (b === target) return true;
    return false;
  }

  // ============================================================
  // Coordinate mapping: viewport pixels -> world units
  // ============================================================
  function mouseToWorld() {
    const container = findGameWorldContainer();
    if (!container || !pixiRenderer || typeof PIXI === "undefined") return null;
    const global = new PIXI.Point();
    const im = pixiRenderer.plugins && pixiRenderer.plugins.interaction;
    if (im && im.mapPositionToPoint) {
      im.mapPositionToPoint(global, mouseClientX, mouseClientY);
    } else {
      // Fallback: map through the canvas rect + resolution.
      const canvas = pixiRenderer.view;
      const rect = canvas.getBoundingClientRect();
      const res = pixiRenderer.resolution || 1;
      global.x =
        ((mouseClientX - rect.left) * (canvas.width / rect.width)) / res;
      global.y =
        ((mouseClientY - rect.top) * (canvas.height / rect.height)) / res;
    }
    const local = container.toLocal(global);
    return { x: local.x, y: local.y };
  }

  // ============================================================
  // Train-mode gate
  // ============================================================
  // Latch the selected mode: read the menu tiles only while they exist (menu
  // present). Once a match starts and the menu is hidden/removed, keep the last
  // known value so the trainer stays enabled for a train match.
  let latchedTrain = false;
  function updateTrainLatch() {
    const tile = document.getElementById("gamemode-5");
    if (tile) {
      latchedTrain = tile.classList.contains("selected");
    } else {
      const sb = document.getElementById("server-block");
      if (sb) latchedTrain = sb.style.display === "none";
      // neither present -> keep previous latch
    }
  }
  function domTrainSelected() {
    return latchedTrain;
  }

  function trainerActive() {
    return !!(planckWorld && ballBody && latchedTrain);
  }

  // ============================================================
  // Goal detection + native goal explosion + shot-timer pop
  // ============================================================
  // Copies the game's goal-scored handler physics/visuals (its Wn function):
  // 20 "ball-part" fragments burst from the ball, the ball is taken out of play
  // (sprite hidden and body deactivated where it died, like the game), the
  // scored-on goal's flash sprite flickers after 1s, the camera shakes, and a
  // radial impulse shoves nearby bodies. No score/banner/reset — the sandbox
  // idles with the ball gone until E brings it back. popBall() (shot timer)
  // reuses the fragment burst, the ball removal and this "ball is gone" state,
  // with a weaker explosion.
  let goalActive = false; // ball is out of play (goal or shot-timer pop)
  let goalParticles = [];
  let goalPartTimer = null; // fragment animation interval
  let goalFlashDelay = null; // 1s timeout before the flash flicker
  let goalFlashTimer = null; // flicker interval
  let goalFlashPair = null; // {left, right} goal-flash sprites
  let goalShakeStart = 0; // performance.now() at trigger; 0 = no shake

  // Runs after every physics step (from the step hook). With the G panel's goal
  // explosion off, the goal lines don't exist as far as the sandbox cares.
  function checkGoal() {
    if (!goalExplosionEnabled) return;
    if (goalActive || !trainerActive()) return;
    const x = ballBody.getPosition().x;
    if (x >= GOAL_LINE_RIGHT_X) triggerGoalExplosion("right");
    else if (x <= GOAL_LINE_LEFT_X) triggerGoalExplosion("left");
  }

  // Physical explosion at (x,y): every active dynamic body within `radius`
  // gets an impulse directed away from the center, `force` strong at the
  // center and falling off linearly to 0 at the edge.
  function explode(x, y, force, radius) {
    if (!planckWorld) return;
    const P = window.planck;
    for (let b = planckWorld.getBodyList(); b; b = b.getNext()) {
      if (!b.isDynamic()) continue;
      if (b.isActive && !b.isActive()) continue;
      const p = b.getPosition();
      let dx = p.x - x;
      let dy = p.y - y;
      const d = Math.hypot(dx, dy);
      if (d >= radius) continue;
      if (d < 1e-6) {
        dx = 1;
        dy = 0;
      } else {
        dx /= d;
        dy /= d;
      }
      const mag = force * (1 - d / radius);
      b.applyLinearImpulse(P.Vec2(dx * mag, dy * mag), p, true);
    }
  }

  function triggerGoalExplosion(side) {
    clearShotPopTimer(); // the ball is leaving play; nothing left to pop
    goalActive = true;
    goalShakeStart = performance.now();
    // getPosition() hands back the body's live transform vector, so copy the
    // scalars out — the burst and the impulse both want the scoring spot.
    const bp = ballBody.getPosition();
    const px = bp.x;
    const py = bp.y;

    burstBallFragments(px, py);

    // Remove the ball: hide its sprite and deactivate its body where it stands.
    // The rest of the world keeps simulating.
    removeBallFromPlay();

    // Physical pushback. The ball is already out of the simulation, so only
    // players and spawned opponents get shoved.
    explode(px, py, GOAL_EXPLOSION_FORCE, GOAL_EXPLOSION_RADIUS);

    // After 1s, flicker the scored-on goal's flash sprite for 1s (visibility
    // toggled every 4th 60Hz tick, like the game).
    goalFlashPair = findGoalFlashSprites();
    if (goalFlashPair) {
      const flash = side === "right" ? goalFlashPair.right : goalFlashPair.left;
      goalFlashDelay = setTimeout(() => {
        goalFlashDelay = null;
        const f0 = performance.now();
        let n = 0;
        goalFlashTimer = setInterval(() => {
          if (performance.now() - f0 > 1000) {
            clearInterval(goalFlashTimer);
            goalFlashTimer = null;
            if (goalFlashPair) {
              goalFlashPair.left.visible = false;
              goalFlashPair.right.visible = false;
            }
          } else if (++n % 4 === 0) {
            flash.visible = !flash.visible;
          }
        }, 1000 / 60);
      }, 1000);
    }

    setStatus("GOAL (" + side + ") — press E to bring the ball back");
    log("goal", side, "ball at", px.toFixed(2), py.toFixed(2));
  }

  // Shot timer expiry: the ball pops where it stands. Same fragment burst and
  // removal as a goal, with the explosion scaled by POP_EXPLOSION_SCALE — no
  // shake, no goal flash. Reuses the goal's "ball is gone" latch so E brings
  // the ball back exactly the same way.
  function popBall() {
    shotPopTimer = null;
    if (goalActive || !trainerActive()) return;
    if (ballBody.isActive && !ballBody.isActive()) return;
    // Copy the scalars out — getPosition() is the body's live vector.
    const bp = ballBody.getPosition();
    const px = bp.x;
    const py = bp.y;

    burstBallFragments(px, py);
    removeBallFromPlay();
    explode(
      px,
      py,
      GOAL_EXPLOSION_FORCE * POP_EXPLOSION_SCALE,
      GOAL_EXPLOSION_RADIUS * POP_EXPLOSION_SCALE,
    );
    goalActive = true;

    setStatus("Ball popped (shot timer) — press E to bring it back");
    log("shot timer pop at", px.toFixed(2), py.toFixed(2));
  }

  function clearShotPopTimer() {
    if (shotPopTimer) {
      clearTimeout(shotPopTimer);
      shotPopTimer = null;
    }
  }

  // Take the ball out of play: stop it, deactivate the body so nothing can
  // collide with it, and hide the sprite — what the game's own handler does. The
  // body stays where the ball died. Moving it off-field would hide the sprite
  // too (the game copies the body position onto it every render frame), but the
  // camera frames the ball in two of its three modes, so the view would follow
  // it out. The next E reactivates the body via restoreBallAfterGoal() and
  // playShot() gives it a real position.
  function removeBallFromPlay() {
    if (!ballBody) return;
    const P = window.planck;
    ballBody.setLinearVelocity(P.Vec2(0, 0));
    ballBody.setAngularVelocity(0);
    ballBody.setActive(false);
    const sprite = findBallSprite();
    if (sprite) sprite.visible = false;
    else log("ball sprite not found; the ball stays drawn where it died");
  }

  // The game keeps its ball sprite in a closure with no global handle, so it has
  // to be resolved out of the display tree. Two predicates pin it down tree-wide:
  // the game stamps lastPhysicsPosition onto every sprite it drives from a body
  // (only the ball and the players), and of those the ball is the one sized off
  // BALL_RADIUS while the players are sized off PLAYER_RADIUS. The game sets both
  // sizes explicitly, so a ball skin doesn't move them. Match load rebuilds the
  // sprite, hence the parent re-check on every call and the drop in
  // resetGoalState().
  let ballSprite = null;

  function findBallSprite() {
    if (ballSprite && ballSprite.parent) return ballSprite;
    ballSprite = null;
    if (!pixiStage || !ballBody) return null;
    const wantW = 2 * ballRadius * BALL_SPRITE_SCALE;
    const queue = [pixiStage];
    while (queue.length) {
      const node = queue.shift();
      if (node.lastPhysicsPosition && Math.abs(node.width - wantW) <= 0.05) {
        ballSprite = node;
        return ballSprite;
      }
      if (node.children) for (const c of node.children) queue.push(c);
    }
    return null;
  }

  // Fragment burst at (px, py): positions/sizes/velocities match the game —
  // spawn within ±half ball radius, drift at 0–5 u/s, spin up to π rad/s, fade
  // over 1s. Any burst still running is dropped first (one burst at a time).
  function burstBallFragments(px, py) {
    if (goalPartTimer) {
      clearInterval(goalPartTimer);
      goalPartTimer = null;
      removeGoalParticles();
    }
    const layer = findGameWorldContainer();
    const partTex = getSheetTexture("ball-part");
    if (layer && partTex) {
      for (let i = 0; i < 20; i++) {
        const s = new PIXI.Sprite(partTex);
        s.x = px + (Math.random() - 0.5) * ballRadius;
        s.y = py + (Math.random() - 0.5) * ballRadius;
        s.originX = s.x;
        s.originY = s.y;
        s.width = 1.5 * 0.233 * ballRadius * 2 * 1.1;
        s.height = (48 / 36) * 0.233 * ballRadius * 2 * 1.1;
        s.anchor.set(0.5);
        s.rotation = Math.random() * Math.PI * 2;
        s.originRotation = s.rotation;
        s.rotationSpeed = Math.random() * Math.PI;
        const ang = Math.random() * Math.PI * 2;
        const speed = 5 * Math.random();
        s.directionX = Math.cos(ang) * speed;
        s.directionY = Math.sin(ang) * speed;
        layer.addChild(s);
        goalParticles.push(s);
      }
      const t0 = performance.now();
      goalPartTimer = setInterval(() => {
        const e = performance.now() - t0;
        if (e > 1000) {
          clearInterval(goalPartTimer);
          goalPartTimer = null;
          removeGoalParticles();
        } else {
          for (const s of goalParticles) {
            s.x = s.originX + (s.directionX * e) / 1000;
            s.y = s.originY + (s.directionY * e) / 1000;
            s.rotation = s.originRotation + (s.rotationSpeed * e) / 1000;
            s.alpha = 1 - e / 1000;
          }
        }
      }, 1000 / 60);
    }
  }

  // Damped 4Hz cosine, 30px amplitude, 1s — the game's goal shake curve.
  // Consumed by the render hook.
  function goalShakeOffset() {
    if (!goalShakeStart) return 0;
    const t = (performance.now() - goalShakeStart) / 1000;
    if (t > 1) {
      goalShakeStart = 0;
      return 0;
    }
    return 30 * Math.cos(t * Math.PI * 2 * 4) * (1 - t);
  }

  // The game creates one "goal-flash" sprite per goal mouth at init (hidden);
  // find both anywhere in the stage and split left/right by x.
  function findGoalFlashSprites() {
    const tex = getSheetTexture("goal-flash");
    if (!tex || !pixiStage) return null;
    const found = [];
    const queue = [pixiStage];
    while (queue.length) {
      const node = queue.shift();
      if (node.texture === tex) found.push(node);
      if (node.children) for (const c of node.children) queue.push(c);
    }
    if (found.length < 2) return null;
    found.sort((a, b) => a.x - b.x);
    return { left: found[0], right: found[found.length - 1] };
  }

  function removeGoalParticles() {
    for (const s of goalParticles) {
      if (s.parent) s.parent.removeChild(s);
    }
    goalParticles = [];
  }

  // Stop every running goal effect; leaves the ball alone.
  function cancelGoalFx() {
    if (goalPartTimer) {
      clearInterval(goalPartTimer);
      goalPartTimer = null;
    }
    if (goalFlashDelay) {
      clearTimeout(goalFlashDelay);
      goalFlashDelay = null;
    }
    if (goalFlashTimer) {
      clearInterval(goalFlashTimer);
      goalFlashTimer = null;
    }
    if (goalFlashPair) {
      goalFlashPair.left.visible = false;
      goalFlashPair.right.visible = false;
      goalFlashPair = null;
    }
    removeGoalParticles();
    goalShakeStart = 0;
  }

  // E with an armed ball calls this before re-placing the ball; a shot-timer
  // pop hides the ball the same way, so it restores the same way. The ball is
  // still where it died on return — the caller must give it a position.
  function restoreBallAfterGoal() {
    cancelGoalFx();
    if (ballBody) ballBody.setActive(true);
    const sprite = findBallSprite();
    if (sprite) sprite.visible = true;
    goalActive = false;
  }

  // World swap mid-goal: old bodies/sprites are gone, just drop the state. A
  // pending pop would fire at a stale ball, so drop that too. The next match
  // builds a fresh ball sprite (visible), so the stale reference goes as well.
  function resetGoalState() {
    clearShotPopTimer();
    cancelGoalFx();
    ballSprite = null;
    goalActive = false;
  }

  // ============================================================
  // Rendering (PIXI graphics in world units)
  // ============================================================
  let liveGfx = null; // current placement/aiming visuals
  let armedGfx = null; // persistent armed-shot + opponent preview

  function ensureGfx() {
    const container = findGameWorldContainer();
    if (!container || typeof PIXI === "undefined") return null;
    if (!liveGfx || liveGfx.parent !== container) {
      if (liveGfx && liveGfx.parent) liveGfx.parent.removeChild(liveGfx);
      liveGfx = new PIXI.Graphics();
      container.addChild(liveGfx);
    }
    if (!armedGfx || armedGfx.parent !== container) {
      if (armedGfx && armedGfx.parent) armedGfx.parent.removeChild(armedGfx);
      armedGfx = new PIXI.Graphics();
      container.addChild(armedGfx);
    }
    // keep both on top
    container.setChildIndex(armedGfx, container.children.length - 1);
    container.setChildIndex(liveGfx, container.children.length - 1);
    return container;
  }

  function drawArrow(g, from, to, color, width, alpha) {
    g.lineStyle(width, color, alpha == null ? 1 : alpha);
    g.moveTo(from.x, from.y);
    g.lineTo(to.x, to.y);
    const ang = Math.atan2(to.y - from.y, to.x - from.x);
    const ha = Math.PI / 7;
    g.moveTo(to.x, to.y);
    g.lineTo(
      to.x - ARROW_HEAD_LEN * Math.cos(ang - ha),
      to.y - ARROW_HEAD_LEN * Math.sin(ang - ha),
    );
    g.moveTo(to.x, to.y);
    g.lineTo(
      to.x - ARROW_HEAD_LEN * Math.cos(ang + ha),
      to.y - ARROW_HEAD_LEN * Math.sin(ang + ha),
    );
  }

  // A launch velocity with (effectively) no magnitude — drawn as a cross.
  function velIsZero(v) {
    return !v || Math.hypot(v.x, v.y) < 1e-6;
  }

  // Small X centered at `at` — marks a zero-speed (stationary) launch, drawn in
  // place of the aim arrow when the cursor sits inside the outline circle.
  function drawCross(g, at, color, width, alpha) {
    g.lineStyle(width, color, alpha == null ? 1 : alpha);
    const h = ARROW_HEAD_LEN * 0.5;
    g.moveTo(at.x - h, at.y - h);
    g.lineTo(at.x + h, at.y + h);
    g.moveTo(at.x - h, at.y + h);
    g.lineTo(at.x + h, at.y - h);
  }

  // Arc of radius r around `origin`, from angle a0 to a1. A polyline rather
  // than PIXI's arc(), which would join the current point to the arc's start.
  // Assumes lineStyle is already set.
  function drawArc(g, origin, r, a0, a1) {
    const segs = Math.max(2, Math.ceil(Math.abs(a1 - a0) / CONE_ARC_STEP));
    for (let i = 0; i <= segs; i++) {
      const ang = a0 + ((a1 - a0) * i) / segs;
      const x = origin.x + r * Math.cos(ang);
      const y = origin.y + r * Math.sin(ang);
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
  }

  // Spread preview for a randomized launch: where the aim arrow's tip can land
  // once randomizeVel has applied its uniform draws. Two nested cones sharing
  // their edges — an arc at the max power, one at the min — and no arrowheads,
  // so the base aim arrow stays the only head on the field.
  //
  // Lengths invert computeAim: a drawn length L means speed
  // (L - radius) / SPEED_DIVISOR, so a speed extreme maps back to
  // L = speed * SPEED_DIVISOR + radius. The min is clamped at zero speed to
  // match randomizeVel, which keeps the inner arc outside the outline circle.
  function drawVarianceCone(
    g,
    origin,
    aimTo,
    radius,
    speedVarKmh,
    angleVarDeg,
    color,
    width,
    alpha,
  ) {
    if (speedVarKmh <= 0 && angleVarDeg <= 0) return;
    const dx = aimTo.x - origin.x;
    const dy = aimTo.y - origin.y;
    const baseLen = Math.hypot(dx, dy);
    // A zero-speed base has no direction to vary; randomizeVel leaves it alone.
    if (baseLen <= radius + 1e-6) return;

    const baseAng = Math.atan2(dy, dx);
    const halfAng = angleVarDeg * (Math.PI / 180);
    const baseSpeed = (baseLen - radius) / SPEED_DIVISOR;
    const dSpeed = speedVarKmh / KMH_PER_WORLD_SPEED;
    const lenAt = (s) => Math.max(0, s) * SPEED_DIVISOR + radius;
    const lenMax = lenAt(baseSpeed + dSpeed);
    const lenMin = lenAt(baseSpeed - dSpeed);
    const coneW = width * CONE_WIDTH_SCALE;
    const coneA = alpha * CONE_ALPHA_SCALE;

    // No angle variance: the edges collapse onto the base ray and the arcs
    // collapse to points, so show the power range as a min and a max arrow.
    if (halfAng <= 0) {
      const tip = (len) => ({
        x: origin.x + Math.cos(baseAng) * len,
        y: origin.y + Math.sin(baseAng) * len,
      });
      drawArrow(g, origin, tip(lenMin), color, coneW, coneA);
      drawArrow(g, origin, tip(lenMax), color, coneW, coneA);
      return;
    }

    g.lineStyle(coneW, color, coneA);
    for (const sign of [-1, 1]) {
      const ang = baseAng + sign * halfAng;
      const ax = Math.cos(ang);
      const ay = Math.sin(ang);
      g.moveTo(origin.x + ax * radius, origin.y + ay * radius);
      g.lineTo(origin.x + ax * lenMax, origin.y + ay * lenMax);
    }
    drawArc(g, origin, lenMax, baseAng - halfAng, baseAng + halfAng);
    // Equal min and max means no speed variance: one arc is the whole cone.
    if (lenMax - lenMin > 1e-6)
      drawArc(g, origin, lenMin, baseAng - halfAng, baseAng + halfAng);
  }

  // Launch direction + speed from an aim origin and the current mouse world pos.
  // radius is the origin's outline-circle radius: distance is measured from the
  // edge of that circle (not its center), and a cursor inside the circle yields
  // zero speed (inside=true) so stationary objects are easy to place.
  function computeAim(origin, mouseW, radius) {
    const r = radius || 0;
    let dx = mouseW.x - origin.x;
    let dy = mouseW.y - origin.y;
    const dist = Math.hypot(dx, dy);
    const inside = dist <= r;
    const edgeDist = Math.max(0, dist - r);
    const speed = edgeDist / SPEED_DIVISOR;
    let dirx = 0,
      diry = 0;
    if (dist > 1e-6) {
      dirx = dx / dist;
      diry = dy / dist;
    }
    if (shiftHeld) {
      dirx = -dirx;
      diry = -diry;
    }
    // Arrow tip: keep the drawn length = mouse distance, in the (possibly
    // inverted) launch direction.
    const aimTo = { x: origin.x + dirx * dist, y: origin.y + diry * dist };
    return {
      speed,
      vel: { x: dirx * speed, y: diry * speed },
      aimTo,
      dist,
      inside,
    };
  }

  // Apply uniform speed + angle variance to a base launch velocity. speedVarKmh
  // is converted to world units (÷ KMH_PER_WORLD_SPEED); angleVarDeg is in
  // degrees. Returns a fresh {x,y}; the base vel is never mutated. A zero-speed
  // base has no direction to vary, so it is returned unchanged.
  function randomizeVel(vel, speedVarKmh, angleVarDeg) {
    const speed0 = Math.hypot(vel.x, vel.y);
    if (speed0 < 1e-6) return { x: vel.x, y: vel.y };
    const uniform = (x) => (Math.random() * 2 - 1) * x;
    const dSpeed = uniform(speedVarKmh) / KMH_PER_WORLD_SPEED;
    const newSpeed = Math.max(0, speed0 + dSpeed);
    const ang =
      Math.atan2(vel.y, vel.x) + uniform(angleVarDeg) * (Math.PI / 180);
    return { x: newSpeed * Math.cos(ang), y: newSpeed * Math.sin(ang) };
  }

  function redraw() {
    if (!ensureGfx()) return;
    liveGfx.clear();
    armedGfx.clear();

    // Persistent armed-shot preview
    if (!decalsHidden && armedShot) {
      armedGfx.lineStyle(LINE_W * 0.8, ARMED_BALL_COLOR, 0.45);
      armedGfx.drawCircle(armedShot.ballPos.x, armedShot.ballPos.y, ballRadius);
      if (velIsZero(armedShot.vel)) {
        drawCross(armedGfx, armedShot.ballPos, ARMED_ARROW_COLOR, LINE_W, 0.45);
      } else {
        drawVarianceCone(
          armedGfx,
          armedShot.ballPos,
          armedShot.aimTo,
          ballRadius,
          ballSpeedVarKmh,
          ballAngleVarDeg,
          ARMED_ARROW_COLOR,
          LINE_W,
          0.45,
        );
        drawArrow(
          armedGfx,
          armedShot.ballPos,
          armedShot.aimTo,
          ARMED_ARROW_COLOR,
          LINE_W,
          0.45,
        );
      }
    }
    // Persistent player-launch preview
    if (!decalsHidden && playerShot) {
      armedGfx.lineStyle(LINE_W * 0.8, ARMED_PLAYER_COLOR, 0.45);
      armedGfx.drawCircle(
        playerShot.ballPos.x,
        playerShot.ballPos.y,
        playerRadius,
      );
      if (velIsZero(playerShot.vel)) {
        drawCross(
          armedGfx,
          playerShot.ballPos,
          ARMED_ARROW_COLOR,
          LINE_W,
          0.45,
        );
      } else {
        drawVarianceCone(
          armedGfx,
          playerShot.ballPos,
          playerShot.aimTo,
          playerRadius,
          playerSpeedVarKmh,
          playerAngleVarDeg,
          ARMED_ARROW_COLOR,
          LINE_W,
          0.45,
        );
        drawArrow(
          armedGfx,
          playerShot.ballPos,
          playerShot.aimTo,
          ARMED_ARROW_COLOR,
          LINE_W,
          0.45,
        );
      }
    }
    // Persistent opponent markers; launched ones also show their aim arrow
    // (or a cross for a zero-speed launch).
    for (let i = 0; !decalsHidden && i < oppMarkers.length; i++) {
      const m = oppMarkers[i];
      armedGfx.lineStyle(LINE_W * 0.8, OPP_GHOST_COLOR, 0.55);
      armedGfx.drawCircle(m.x, m.y, playerRadius);
      if (m.vel && velIsZero(m.vel)) {
        drawCross(armedGfx, m, ARMED_ARROW_COLOR, LINE_W, 0.45);
      } else if (m.aimTo) {
        drawArrow(armedGfx, m, m.aimTo, ARMED_ARROW_COLOR, LINE_W, 0.45);
      }
    }

    const mouseW = mouseToWorld();

    if (state === State.PLACING_BALL && mouseW) {
      liveGfx.lineStyle(LINE_W, GHOST_BALL_COLOR, 0.9);
      liveGfx.beginFill(GHOST_BALL_COLOR, 0.2);
      liveGfx.drawCircle(mouseW.x, mouseW.y, ballRadius);
      liveGfx.endFill();
    } else if (state === State.AIMING && mouseW && placedBallPos) {
      // ghost ball fixed at placed pos, arrow to mouse
      liveGfx.lineStyle(LINE_W, GHOST_BALL_COLOR, 0.9);
      liveGfx.beginFill(GHOST_BALL_COLOR, 0.2);
      liveGfx.drawCircle(placedBallPos.x, placedBallPos.y, ballRadius);
      liveGfx.endFill();
      const aim = computeAim(placedBallPos, mouseW, ballRadius);
      if (aim.inside) drawCross(liveGfx, placedBallPos, ARROW_COLOR, LINE_W, 1);
      else {
        drawVarianceCone(
          liveGfx,
          placedBallPos,
          aim.aimTo,
          ballRadius,
          ballSpeedVarKmh,
          ballAngleVarDeg,
          ARROW_COLOR,
          LINE_W,
          1,
        );
        drawArrow(liveGfx, placedBallPos, aim.aimTo, ARROW_COLOR, LINE_W, 1);
      }
      setStatus(
        "AIMING — speed " +
          aim.speed.toFixed(2) +
          (shiftHeld ? "  [INVERTED]" : ""),
      );
    } else if (state === State.PLACING_PLAYER && mouseW) {
      liveGfx.lineStyle(LINE_W, PLAYER_GHOST_COLOR, 0.9);
      liveGfx.beginFill(PLAYER_GHOST_COLOR, 0.2);
      liveGfx.drawCircle(mouseW.x, mouseW.y, playerRadius);
      liveGfx.endFill();
    } else if (state === State.AIMING_PLAYER && mouseW && placedPlayerPos) {
      liveGfx.lineStyle(LINE_W, PLAYER_GHOST_COLOR, 0.9);
      liveGfx.beginFill(PLAYER_GHOST_COLOR, 0.2);
      liveGfx.drawCircle(placedPlayerPos.x, placedPlayerPos.y, playerRadius);
      liveGfx.endFill();
      const aim = computeAim(placedPlayerPos, mouseW, playerRadius);
      if (aim.inside)
        drawCross(liveGfx, placedPlayerPos, ARROW_COLOR, LINE_W, 1);
      else {
        drawVarianceCone(
          liveGfx,
          placedPlayerPos,
          aim.aimTo,
          playerRadius,
          playerSpeedVarKmh,
          playerAngleVarDeg,
          ARROW_COLOR,
          LINE_W,
          1,
        );
        drawArrow(liveGfx, placedPlayerPos, aim.aimTo, ARROW_COLOR, LINE_W, 1);
      }
      setStatus(
        "AIMING PLAYER — speed " +
          aim.speed.toFixed(2) +
          (shiftHeld ? "  [INVERTED]" : ""),
      );
    } else if (state === State.PLACING_OPP && mouseW) {
      // With SHIFT held the next click launches (never removes); otherwise red
      // when hovering an existing marker (click removes it).
      const removing = !shiftHeld && markerIndexNear(mouseW) !== -1;
      const col = removing ? 0xff2222 : OPP_GHOST_COLOR;
      liveGfx.lineStyle(LINE_W, col, 0.9);
      liveGfx.beginFill(col, removing ? 0.1 : 0.2);
      liveGfx.drawCircle(mouseW.x, mouseW.y, playerRadius);
      liveGfx.endFill();
    } else if (state === State.AIMING_OPP && mouseW && placedOppPos) {
      liveGfx.lineStyle(LINE_W, OPP_GHOST_COLOR, 0.9);
      liveGfx.beginFill(OPP_GHOST_COLOR, 0.2);
      liveGfx.drawCircle(placedOppPos.x, placedOppPos.y, playerRadius);
      liveGfx.endFill();
      const aim = computeAim(placedOppPos, mouseW, playerRadius);
      if (aim.inside) drawCross(liveGfx, placedOppPos, ARROW_COLOR, LINE_W, 1);
      else drawArrow(liveGfx, placedOppPos, aim.aimTo, ARROW_COLOR, LINE_W, 1);
      setStatus(
        "AIMING OPPONENT — speed " +
          aim.speed.toFixed(2) +
          (shiftHeld ? "  [INVERTED]" : ""),
      );
    }
  }

  // ============================================================
  // Actions
  // ============================================================
  function playShot() {
    if (!planckWorld) return;
    const P = window.planck;

    setAttemptCount(attemptCount + 1);

    // Opponents: rebuild from markers (count resets every E). Every marker gets
    // a synthetic body so all opponents share identical physics; the native
    // opponent (fe[1]) stays parked and unused.
    destroySpawnedOpponents();
    for (let i = 0; i < oppMarkers.length; i++) {
      spawnedOpponents.push(spawnOpponentBody(oppMarkers[i]));
    }
    // Launched opponents fire with the ball: on the delayed tick if a player
    // launch is armed, otherwise immediately (the delay is the player's alone).
    const launchedOpps = spawnedOpponents.filter((o) => o.launchVel);

    // A goal leaves the ball hidden + deactivated; E always brings it back.
    // An armed ball is re-placed below; without one the ball returns to field
    // center so it doesn't reappear in-goal and immediately re-trigger.
    if (goalActive) {
      restoreBallAfterGoal();
      if (!armedShot && ballBody) {
        ballBody.setTransform(
          P.Vec2(FIELD_CENTER_X, FIELD_CENTER_Y),
          ballBody.getAngle(),
        );
        ballBody.setLinearVelocity(P.Vec2(0, 0));
        ballBody.setAngularVelocity(0);
        ballBody.setAwake(true);
      }
    }

    // Positions reset now (t=0), velocities zeroed so bodies sit still.
    if (playerShot && localPlayerBody) {
      localPlayerBody.setTransform(
        P.Vec2(playerShot.ballPos.x, playerShot.ballPos.y),
        localPlayerBody.getAngle(),
      );
      localPlayerBody.setLinearVelocity(P.Vec2(0, 0));
      localPlayerBody.setAngularVelocity(0);
      localPlayerBody.setAwake(true);
    }
    if (armedShot && ballBody) {
      ballBody.setTransform(
        P.Vec2(armedShot.ballPos.x, armedShot.ballPos.y),
        ballBody.getAngle(),
      );
      ballBody.setLinearVelocity(P.Vec2(0, 0));
      ballBody.setAngularVelocity(0);
      ballBody.setAwake(true);
    }

    // Apply launch velocities. When a player launch is armed, ALL launches
    // (player, ball, opponents) are delayed by a fresh draw from the
    // [min, max] delay window; otherwise everything launches immediately.
    if (ballLaunchTimer) {
      clearTimeout(ballLaunchTimer);
      ballLaunchTimer = null;
    }
    clearShotPopTimer(); // a re-played E restarts the shot timer from scratch
    const pShot = playerShot;
    const bShot = armedShot;
    const launch = () => {
      ballLaunchTimer = null;
      launchPending = false; // release the player/opponent pins before velocity
      if (pShot && playerShot === pShot && localPlayerBody) {
        const v = randomizeVel(pShot.vel, playerSpeedVarKmh, playerAngleVarDeg);
        localPlayerBody.setLinearVelocity(P.Vec2(v.x, v.y));
        localPlayerBody.setAngularVelocity(0);
        localPlayerBody.setAwake(true);
      }
      if (bShot && armedShot === bShot && ballBody) {
        const v = randomizeVel(bShot.vel, ballSpeedVarKmh, ballAngleVarDeg);
        ballBody.setLinearVelocity(P.Vec2(v.x, v.y));
        ballBody.setAngularVelocity(0);
        ballBody.setAwake(true);
      }
      for (const o of launchedOpps) {
        if (!o.body || !bodyInWorld(o.body)) continue; // re-played E stales these
        o.body.setLinearVelocity(P.Vec2(o.launchVel.x, o.launchVel.y));
        o.body.setAngularVelocity(0);
        o.body.setAwake(true);
      }
      // The shot timer counts from the launch itself, not from the E press, so
      // the pre-launch delay never eats into it.
      if (shotTimerMs > 0) shotPopTimer = setTimeout(popBall, shotTimerMs);
    };
    if (pShot) {
      launchPending = true; // freeze player + launched opponents during the delay
      ballLaunchTimer = setTimeout(launch, randomLaunchDelayMs());
    } else {
      launch(); // no player armed: ball + any launched opponents fire immediately
    }
    scheduleDecalHide(!!pShot);
  }

  // Drop the persistent decals partway through the pre-launch delay, so the
  // launch itself is unaided. The deadline is half the delay window's MINIMUM,
  // not half the roll: a fixed vanish moment leaks nothing about when this E's
  // launch actually fires. Without a player launch there is no delay at all, so
  // the decals go at once. Called on every E; a no-op while the toggle is off.
  function scheduleDecalHide(delayed) {
    if (hideDecalsTimer) {
      clearTimeout(hideDecalsTimer);
      hideDecalsTimer = null;
    }
    if (!hideArrowsInPlay) return;
    const after = delayed
      ? Math.min(launchDelayMinMs, launchDelayMaxMs) / 2
      : 0;
    if (after <= 0) {
      decalsHidden = true; // no wait to schedule; skip a frame of visibility
      return;
    }
    hideDecalsTimer = setTimeout(() => {
      hideDecalsTimer = null;
      decalsHidden = true;
    }, after);
  }

  // Bring the decals back and drop any pending hide. Every trainer hotkey except
  // Q runs this; E runs it too, then re-arms the hide via playShot.
  function showDecals() {
    if (hideDecalsTimer) {
      clearTimeout(hideDecalsTimer);
      hideDecalsTimer = null;
    }
    decalsHidden = false;
  }

  // Uniform draw from the launch-delay window, re-rolled on every E. Order
  // agnostic, so a min above the max still gives that window.
  function randomLaunchDelayMs() {
    const lo = Math.min(launchDelayMinMs, launchDelayMaxMs);
    const hi = Math.max(launchDelayMinMs, launchDelayMaxMs);
    return lo + Math.random() * (hi - lo);
  }

  // "1000" for a fixed delay, "800–1200" for a range — status-line text.
  function launchDelayWindowText() {
    const lo = Math.min(launchDelayMinMs, launchDelayMaxMs);
    const hi = Math.max(launchDelayMinMs, launchDelayMaxMs);
    return lo === hi ? String(lo) : lo + "–" + hi;
  }

  // Mirror the whole armed setup across the field's vertical center line
  // (x -> 2·C - x, y unchanged; vel.x flips). E then launches from the
  // mirrored positions. This is an involution, so pressing M again restores
  // the original setup. Independent of the setup codec.
  function mirrorSetup() {
    const C = FIELD_CENTER_X;
    const mirrorShot = (s) => {
      if (!s) return null;
      const ballPos = { x: 2 * C - s.ballPos.x, y: s.ballPos.y };
      const vel = { x: -s.vel.x, y: s.vel.y };
      return { ballPos, vel, aimTo: aimToFrom(ballPos, vel) };
    };
    armedShot = mirrorShot(armedShot);
    playerShot = mirrorShot(playerShot);
    oppMarkers = oppMarkers.map((m) => {
      const x = 2 * C - m.x;
      if (!m.vel) return { x, y: m.y };
      // Launched opponent: flip vel.x like a shot, keep the marker launchable.
      const vel = { x: -m.vel.x, y: m.vel.y };
      return { x, y: m.y, vel, aimTo: aimToFrom({ x, y: m.y }, vel) };
    });
    // Existing spawned bodies belong to the un-mirrored markers; drop them so
    // the next E rebuilds from the mirrored markers.
    destroySpawnedOpponents();
    setStatus("Setup mirrored across field center — press E to play");
  }

  function cancelPlacement() {
    state = State.IDLE;
    placedBallPos = null;
    placedPlayerPos = null;
    placedOppPos = null;
    setStatus("");
  }

  // ============================================================
  // Shareable setup codec (binary pack -> base64 ASCII)
  // ============================================================
  // Layout (little-endian): [0]=version, [1]=flags, then 11 float32
  // (armed{ballx,bally,velx,vely}, player{x,y,velx,vely}, delayMinMs,
  // delayMaxMs, shotTimerMs), then 1 byte oppCount, then per marker: 1 flag
  // byte (bit0=launched), 2 float32 (x,y), and — only when launched — 2 more
  // float32 (velx,vely). flags bit0=armedShot present, bit1=playerShot.
  //
  // v3 (legacy, still decoded): same but a 9-float head with one delayMs and
  // the same per-marker format. v2 (legacy): the 9-float head, then
  // oppCount*2 float32 (x,y) with every marker stationary. v1 (legacy):
  // [0]=1, [1]=flags(bit2=single opponent), then 11 float32 — armed{4},
  // player{4}, opponent{x,y}, delayMs LAST. 46 bytes; the single opponent
  // (bit2) maps to marker 0. decodeSetup normalizes all versions to
  // { flags, f[0..10]=shots+delay window+shot timer, markers[] } where each
  // marker is {x,y} or {x,y,vel:{x,y}}; pre-v4 codes get min=max=delayMs and
  // a shot timer of 0.
  const CODE_VERSION = 4;
  const CODE_HEAD_BYTES = 2 + 11 * 4; // 46 — v4
  const CODE_V3_HEAD_BYTES = 2 + 9 * 4; // 38 — v2/v3
  const CODE_V1_BYTES = 2 + 11 * 4; // 46

  function aimToFrom(pos, vel) {
    // aimTo = pos + vel * SPEED_DIVISOR (see computeAim); vel already carries
    // the (possibly inverted) launch direction and magnitude.
    return {
      x: pos.x + vel.x * SPEED_DIVISOR,
      y: pos.y + vel.y * SPEED_DIVISOR,
    };
  }

  function encodeSetup() {
    const n = Math.min(oppMarkers.length, 255);
    // Per marker: 1 flag byte + 8 (x,y); launched markers add 8 more (velx,vely).
    let markerBytes = 0;
    for (let i = 0; i < n; i++) markerBytes += 9 + (oppMarkers[i].vel ? 8 : 0);
    const buf = new ArrayBuffer(CODE_HEAD_BYTES + 1 + markerBytes);
    const dv = new DataView(buf);
    dv.setUint8(0, CODE_VERSION);
    let flags = 0;
    if (armedShot) flags |= 1;
    if (playerShot) flags |= 2;
    dv.setUint8(1, flags);
    const head = [
      armedShot ? armedShot.ballPos.x : 0,
      armedShot ? armedShot.ballPos.y : 0,
      armedShot ? armedShot.vel.x : 0,
      armedShot ? armedShot.vel.y : 0,
      playerShot ? playerShot.ballPos.x : 0,
      playerShot ? playerShot.ballPos.y : 0,
      playerShot ? playerShot.vel.x : 0,
      playerShot ? playerShot.vel.y : 0,
      launchDelayMinMs,
      launchDelayMaxMs,
      shotTimerMs,
    ];
    for (let i = 0; i < head.length; i++)
      dv.setFloat32(2 + i * 4, head[i], true);
    dv.setUint8(CODE_HEAD_BYTES, n);
    let off = CODE_HEAD_BYTES + 1;
    for (let i = 0; i < n; i++) {
      const m = oppMarkers[i];
      const launched = !!m.vel;
      dv.setUint8(off, launched ? 1 : 0);
      off += 1;
      dv.setFloat32(off, m.x, true);
      dv.setFloat32(off + 4, m.y, true);
      off += 8;
      if (launched) {
        dv.setFloat32(off, m.vel.x, true);
        dv.setFloat32(off + 4, m.vel.y, true);
        off += 8;
      }
    }
    let bin = "";
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function decodeSetup(code) {
    const bin = atob(code.trim());
    if (bin.length < 2) throw new Error("bad length");
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dv = new DataView(bytes.buffer);
    const version = dv.getUint8(0);
    const flags = dv.getUint8(1);

    // v1: 11 floats, delay last, single opponent (bit2) at floats 8-9.
    if (version === 1) {
      if (bin.length !== CODE_V1_BYTES) throw new Error("bad length");
      const f = [];
      for (let i = 0; i < 8; i++) f.push(dv.getFloat32(2 + i * 4, true));
      const delay = dv.getFloat32(2 + 10 * 4, true);
      f.push(delay, delay, 0); // delayMs -> min = max = f[8] = f[9]; timer off
      const markers =
        flags & 4
          ? [
              {
                x: dv.getFloat32(2 + 8 * 4, true),
                y: dv.getFloat32(2 + 9 * 4, true),
              },
            ]
          : [];
      return { flags, f, markers };
    }

    if (version < 2 || version > 4) throw new Error("bad version");
    // v4 carries an 11-float head (delay window + shot timer); v2/v3 carry 9
    // (a single delay), normalized below.
    const headBytes = version === 4 ? CODE_HEAD_BYTES : CODE_V3_HEAD_BYTES;
    const headFloats = version === 4 ? 11 : 9;
    if (bin.length < headBytes + 1) throw new Error("bad length");
    const f = [];
    for (let i = 0; i < headFloats; i++) f.push(dv.getFloat32(2 + i * 4, true));
    if (version !== 4) f.push(f[8], 0); // min = max = delayMs; timer off
    const n = dv.getUint8(headBytes);
    const markers = [];
    let off = headBytes + 1;

    // v2: oppCount fixed-size stationary markers (x,y) only.
    if (version === 2) {
      if (bin.length !== headBytes + 1 + n * 8) throw new Error("bad length");
      for (let i = 0; i < n; i++) {
        markers.push({
          x: dv.getFloat32(off, true),
          y: dv.getFloat32(off + 4, true),
        });
        off += 8;
      }
      return { flags, f, markers };
    }

    // v3/v4: per marker a flag byte (bit0=launched) + x,y, plus velx,vely when
    // set.
    for (let i = 0; i < n; i++) {
      if (off + 9 > bin.length) throw new Error("bad length");
      const launched = dv.getUint8(off) === 1;
      off += 1;
      const x = dv.getFloat32(off, true);
      const y = dv.getFloat32(off + 4, true);
      off += 8;
      if (launched) {
        if (off + 8 > bin.length) throw new Error("bad length");
        markers.push({
          x,
          y,
          vel: { x: dv.getFloat32(off, true), y: dv.getFloat32(off + 4, true) },
        });
        off += 8;
      } else {
        markers.push({ x, y });
      }
    }
    if (off !== bin.length) throw new Error("bad length");
    return { flags, f, markers };
  }

  function applySetup(code) {
    const { flags, f, markers } = decodeSetup(code);
    if (flags & 1) {
      const ballPos = { x: f[0], y: f[1] };
      const vel = { x: f[2], y: f[3] };
      armedShot = { ballPos, vel, aimTo: aimToFrom(ballPos, vel) };
    } else armedShot = null;
    if (flags & 2) {
      const pos = { x: f[4], y: f[5] };
      const vel = { x: f[6], y: f[7] };
      playerShot = { ballPos: pos, vel, aimTo: aimToFrom(pos, vel) };
    } else playerShot = null;
    launchDelayMinMs = f[8];
    launchDelayMaxMs = f[9];
    shotTimerMs = f[10];
    clearShotPopTimer(); // the pasted timer applies from the next E, not now
    destroySpawnedOpponents(); // markers changed; existing spawns are stale
    oppMarkers = markers.map((m) =>
      m.vel
        ? { x: m.x, y: m.y, vel: m.vel, aimTo: aimToFrom(m, m.vel) }
        : { x: m.x, y: m.y },
    );
  }

  function copySetupCode() {
    const code = encodeSetup();
    const done = () => setStatus("Setup code copied");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(code).then(done, () => {
        window.prompt("Copy this setup code:", code);
        done();
      });
    } else {
      window.prompt("Copy this setup code:", code);
      done();
    }
  }

  function pasteSetupCode() {
    const code = window.prompt("Paste setup code:");
    if (!code) return;
    try {
      applySetup(code);
      setStatus("Setup loaded from code");
    } catch (err) {
      setStatus("Invalid setup code");
      log("decode failed", err);
    }
  }

  // Advance the state machine on a left click at the current mouse world pos.
  function handlePlacementClick() {
    const mouseW = mouseToWorld();
    if (!mouseW) return;
    if (state === State.PLACING_BALL) {
      placedBallPos = { x: mouseW.x, y: mouseW.y };
      state = State.AIMING;
      setStatus("AIMING — move to aim, SHIFT inverts, click to set speed");
    } else if (state === State.AIMING) {
      const aim = computeAim(placedBallPos, mouseW, ballRadius);
      armedShot = { ballPos: placedBallPos, vel: aim.vel, aimTo: aim.aimTo };
      placedBallPos = null;
      state = State.IDLE;
      setStatus("Armed (speed " + aim.speed.toFixed(2) + ") — press E to play");
    } else if (state === State.PLACING_PLAYER) {
      placedPlayerPos = { x: mouseW.x, y: mouseW.y };
      state = State.AIMING_PLAYER;
      setStatus(
        "AIMING PLAYER — move to aim, SHIFT inverts, click to set speed",
      );
    } else if (state === State.AIMING_PLAYER) {
      const aim = computeAim(placedPlayerPos, mouseW, playerRadius);
      playerShot = { ballPos: placedPlayerPos, vel: aim.vel, aimTo: aim.aimTo };
      placedPlayerPos = null;
      state = State.IDLE;
      setStatus(
        "Player armed (speed " +
          aim.speed.toFixed(2) +
          ") — E plays; all launches delayed " +
          launchDelayWindowText() +
          "ms",
      );
    } else if (state === State.PLACING_OPP) {
      if (shiftHeld) {
        // SHIFT-click arms the aim step: set the origin, next click sets speed.
        placedOppPos = { x: mouseW.x, y: mouseW.y };
        state = State.AIMING_OPP;
        setStatus(
          "AIMING OPPONENT — move to aim, SHIFT inverts, click to set speed",
        );
      } else {
        // Toggle: click near an existing marker removes it, else add a
        // stationary one. Stay in PLACING_OPP so several can be placed.
        const idx = markerIndexNear(mouseW);
        if (idx !== -1) {
          oppMarkers.splice(idx, 1);
        } else {
          oppMarkers.push({ x: mouseW.x, y: mouseW.y });
        }
        setStatus(oppPlacingStatus());
      }
    } else if (state === State.AIMING_OPP) {
      const aim = computeAim(placedOppPos, mouseW, playerRadius);
      // Inside the outline circle => still a launched marker, just 0 speed (no
      // brake) — same as a normal launch with zero velocity.
      oppMarkers.push({
        x: placedOppPos.x,
        y: placedOppPos.y,
        vel: aim.vel,
        aimTo: aim.aimTo,
      });
      placedOppPos = null;
      state = State.PLACING_OPP; // back to placing so more can be added
      setStatus(
        "Opponent launched (speed " +
          aim.speed.toFixed(2) +
          ") — " +
          oppPlacingStatus(),
      );
    }
  }

  function oppPlacingStatus() {
    return (
      "PLACING OPPONENTS — " +
      oppMarkers.length +
      " placed (⇧-click = launched, click to remove, F/ESC done)"
    );
  }

  // Index of a marker within the remove radius of a world point, else -1.
  function markerIndexNear(p) {
    const r = playerRadius * OPP_REMOVE_RADIUS_FACTOR;
    const r2 = r * r;
    for (let i = 0; i < oppMarkers.length; i++) {
      const m = oppMarkers[i];
      if ((m.x - p.x) ** 2 + (m.y - p.y) ** 2 <= r2) return i;
    }
    return -1;
  }

  function placingActive() {
    return state !== State.IDLE;
  }

  // ============================================================
  // Input listeners
  // ============================================================
  function isTypingTarget(el) {
    if (!el) return false;
    const tag = el.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable;
  }

  // Mouse position is always tracked (passive, never suppressed).
  window.addEventListener(
    "mousemove",
    (e) => {
      mouseClientX = e.clientX;
      mouseClientY = e.clientY;
    },
    { passive: true, capture: true },
  );

  // Capture-phase mouse suppression during placement/aiming; left mousedown
  // advances the state machine.
  function swallow(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  // Dedupe: preventDefault() on pointerdown suppresses the compatibility
  // mousedown/click, but on browsers without pointer events only mousedown
  // fires. Act on whichever comes first, ignore the twin.
  let lastClickAt = 0;
  function tryPlacementClick() {
    const now = performance.now();
    if (now - lastClickAt < 200) return;
    lastClickAt = now;
    handlePlacementClick();
  }

  // ============================================================
  // G panel pointer input
  // ============================================================
  // The game binds mousedown at capture phase and preventDefault()s it, which
  // kills focus and the native slider drag inside the panel. Whoever registers
  // first wins that phase and we can lose the race — another userscript injected
  // ahead of us delays us past the game's own registration — so the panel does
  // not use the mousedown default at all. It is driven from pointerdown, which
  // the game does not bind, and the shield below preventDefault()s that, which
  // suppresses the compatibility mousedown/click so the game never sees the
  // press either. Registered before the shield so it still runs after the
  // shield's stopImmediatePropagation.
  // On a browser without pointer events only mousedown fires, and there the
  // game may still act on a panel press.
  const PANEL_THUMB_W = 16; // native range thumb; travel is inset by half of it
  const HAS_POINTER = "onpointerdown" in window;
  let panelDrag = null; // range input being dragged, else null

  function panelSliderSet(slider, clientX) {
    const r = slider.getBoundingClientRect();
    const min = parseFloat(slider.min) || 0;
    const max = parseFloat(slider.max) || 0;
    const step = parseFloat(slider.step) || 1;
    const travel = Math.max(1, r.width - PANEL_THUMB_W);
    const t = (clientX - r.left - PANEL_THUMB_W / 2) / travel;
    const raw = min + Math.min(Math.max(t, 0), 1) * (max - min);
    const v = Math.min(max, Math.max(min, Math.round(raw / step) * step));
    if (String(v) === slider.value) return;
    slider.value = String(v);
    // The row's own "input" listener owns the field write and the box update.
    slider.dispatchEvent(new Event("input"));
  }

  function panelPress(e) {
    const t = e.target;
    if (!t || t.tagName !== "INPUT") return;
    if (t.type === "range") {
      panelDrag = t;
      panelSliderSet(t, e.clientX);
    } else if (t.type === "checkbox") {
      t.checked = !t.checked;
      t.dispatchEvent(new Event("change"));
    } else {
      // No mousedown default means no caret placement either; select instead so
      // a typed value replaces the old one.
      t.focus();
      t.select();
    }
  }

  for (const type of ["pointerdown", "mousedown"]) {
    window.addEventListener(
      type,
      (e) => {
        // Where pointer events exist the mousedown twin is suppressed anyway, so
        // it is ignored outright rather than deduped on a timer — a timer window
        // would also eat the second half of a fast double-click.
        if (type === "mousedown" && HAS_POINTER) return;
        if (state !== State.SETTINGS || e.button !== 0) return;
        if (!settingsEl || !settingsEl.contains(e.target)) return;
        panelPress(e);
      },
      true,
    );
  }
  // Drag tracking is not bound to the slider: the pointer leaves it constantly.
  for (const type of ["pointermove", "mousemove"]) {
    window.addEventListener(
      type,
      (e) => {
        if (panelDrag) panelSliderSet(panelDrag, e.clientX);
      },
      true,
    );
  }
  for (const type of ["pointerup", "mouseup", "pointercancel"]) {
    window.addEventListener(
      type,
      () => {
        panelDrag = null;
      },
      true,
    );
  }

  for (const type of [
    "mousedown",
    "mouseup",
    "click",
    "pointerdown",
    "pointerup",
    "contextmenu",
  ]) {
    window.addEventListener(
      type,
      (e) => {
        if (!trainerActive() || !placingActive()) return;
        // Settings menu is open. The panel's controls were already driven by the
        // pointer layer above, so the press has nothing left to do here: kill its
        // default action (that suppresses the compatibility mousedown/click, so
        // the game gets no press at all) and keep it away from the game's own
        // handlers. Canvas clicks are not placement.
        if (state === State.SETTINGS) {
          if (settingsEl && settingsEl.contains(e.target)) swallow(e);
          return;
        }
        // ignore interactions on our overlay
        if (overlayEl && overlayEl.contains(e.target)) return;
        swallow(e);
        if (
          (type === "pointerdown" || type === "mousedown") &&
          e.button === 0
        ) {
          tryPlacementClick();
        }
      },
      true,
    );
  }

  // Trainer hotkeys that restore hidden decals, minus Q (overlay toggle only)
  // and G/ESC (handled in the capture listener below, which swallows them before
  // the main handler runs). SHIFT variants share these keys.
  const DECAL_RESTORE_KEYS = new Set(["r", "t", "f", "e", "m", "c", "v"]);

  // Global G / ESC: opening & closing the parameters panel must win over ALL
  // focus. Registered before the shield (below) and the main handler, so it
  // fires first in the capture phase — even when a panel input has focus (where
  // the shield would otherwise swallow the key and the main handler
  // early-returns on isTyping).
  window.addEventListener(
    "keydown",
    (e) => {
      if (!trainerActive()) return;
      const g =
        e.key.toLowerCase() === "g" && !e.ctrlKey && !e.metaKey && !e.altKey;
      const esc = e.key === "Escape";
      if (state === State.SETTINGS) {
        // Panel open: G or ESC always closes, regardless of focus.
        if (!g && !esc) return;
        closeSettings();
      } else if (g && !isTypingTarget(document.activeElement)) {
        // Panel closed: G opens, unless typing in some other field (chat, etc.)
        // so G isn't hijacked from the game's inputs.
        openSettings();
      } else {
        return;
      }
      // Both are trainer hotkeys, and this listener swallows them, so restore
      // hidden decals here instead of in the main handler.
      showDecals();
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true,
  );

  // Shield the settings panel's inputs from the game's key handlers (it binds
  // keydown/keyup that can preventDefault). We run before the game, so stopping
  // propagation here keeps the game out while native typing still works.
  for (const type of ["keydown", "keyup", "keypress"]) {
    window.addEventListener(
      type,
      (e) => {
        if (settingsEl && settingsEl.contains(e.target))
          e.stopImmediatePropagation();
      },
      true,
    );
  }

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Shift") shiftHeld = true;
      if (!trainerActive()) return;
      if (isTypingTarget(document.activeElement)) return;

      const k = e.key.toLowerCase();
      // Any trainer hotkey except Q un-hides the decals. Q only toggles the
      // overlay list, so it must leave a hidden field hidden. Game keys (WASD,
      // etc.) fall through untouched.
      if (DECAL_RESTORE_KEYS.has(k) || e.key === "Escape") showDecals();
      if (k === "r") {
        if (e.shiftKey) {
          // SHIFT+R: remove the ball placement entirely.
          armedShot = null;
          if (state === State.PLACING_BALL || state === State.AIMING)
            cancelPlacement();
          setStatus("Ball placement removed");
        } else if (state === State.PLACING_BALL || state === State.AIMING) {
          // Toggle: pressing R during the R flow cancels it.
          cancelPlacement();
        } else {
          state = State.PLACING_BALL;
          placedBallPos = null;
          setStatus("PLACING BALL — click to set position");
        }
        swallow(e);
      } else if (k === "e") {
        playShot();
        swallow(e);
      } else if (k === "f") {
        if (e.shiftKey) {
          // SHIFT+F: remove all opponent markers + spawned bodies.
          oppMarkers = [];
          destroySpawnedOpponents();
          if (state === State.PLACING_OPP || state === State.AIMING_OPP)
            cancelPlacement();
          setStatus("All opponents removed");
        } else if (state === State.PLACING_OPP || state === State.AIMING_OPP) {
          // Toggle: pressing F during opponent placement exits the mode.
          cancelPlacement();
        } else {
          state = State.PLACING_OPP;
          setStatus(oppPlacingStatus());
        }
        swallow(e);
      } else if (k === "t") {
        if (e.shiftKey) {
          // SHIFT+T: remove the player launch entirely.
          playerShot = null;
          if (state === State.PLACING_PLAYER || state === State.AIMING_PLAYER)
            cancelPlacement();
          setStatus("Player launch removed");
        } else if (
          state === State.PLACING_PLAYER ||
          state === State.AIMING_PLAYER
        ) {
          // Toggle: pressing T during the T flow cancels it.
          cancelPlacement();
        } else {
          state = State.PLACING_PLAYER;
          placedPlayerPos = null;
          setStatus("PLACING PLAYER — click to set position");
        }
        swallow(e);
      } else if (k === "m") {
        mirrorSetup();
        swallow(e);
      } else if (k === "c") {
        copySetupCode();
        swallow(e);
      } else if (k === "v") {
        pasteSetupCode();
        swallow(e);
      } else if (k === "q") {
        toggleCollapse();
        swallow(e);
      } else if (e.key === "Escape") {
        if (state === State.SETTINGS) {
          closeSettings();
          swallow(e);
        } else if (placingActive()) {
          cancelPlacement();
          swallow(e);
        }
      }
    },
    true,
  );

  window.addEventListener(
    "keyup",
    (e) => {
      if (e.key === "Shift") shiftHeld = false;
    },
    true,
  );

  // ============================================================
  // Overlay
  // ============================================================
  let overlayEl = null;
  let statusEl = null;
  let listEl = null;
  let collapsed = OVERLAY_START_COLLAPSED;

  const HOTKEYS = [
    ["R", "Place ball (again to cancel)"],
    ["T", "Place player (again to cancel)"],
    ["F", "Place opponents (⇧-click = launched, click to remove)"],
    ["E", "Play (spawns opponents; restores an exploded ball)"],
    ["M", "Mirror setup across field center (again to reset)"],
    ["⇧R/T/F", "Remove ball / player / all opponents"],
    ["C / V", "Copy / paste setup code"],
    ["G", "Update parameters (variance, delay, timer, explosion, hide arrows)"],
    ["Q", "Toggle this list"],
    ["ESC", "Cancel placement"],
  ];

  function buildOverlay() {
    if (overlayEl) return;
    overlayEl = document.createElement("div");
    overlayEl.style.cssText = [
      "position:fixed",
      "left:12px",
      "bottom:12px",
      "z-index:2147483647",
      "font-family:monospace",
      "font-size:12px",
      "color:#fff",
      "background:rgba(0,0,0,0.65)",
      "border:1px solid rgba(255,255,255,0.25)",
      "border-radius:6px",
      "padding:8px 10px",
      "pointer-events:auto",
      "user-select:none",
      "line-height:1.5",
    ].join(";");

    const title = document.createElement("div");
    title.textContent = "TRAIN TRAINER  (Q to toggle)";
    title.style.cssText = "font-weight:bold;margin-bottom:4px;opacity:0.85";
    overlayEl.appendChild(title);

    listEl = document.createElement("div");
    for (const [key, desc] of HOTKEYS) {
      const row = document.createElement("div");
      const kEl = document.createElement("span");
      kEl.textContent = key;
      kEl.style.cssText =
        "display:inline-block;min-width:34px;font-weight:bold;color:#ffcc00";
      const dEl = document.createElement("span");
      dEl.textContent = desc;
      row.appendChild(kEl);
      row.appendChild(dEl);
      listEl.appendChild(row);
    }
    overlayEl.appendChild(listEl);

    statusEl = document.createElement("div");
    statusEl.style.cssText =
      "margin-top:6px;padding-top:4px;border-top:1px solid rgba(255,255,255,0.2);color:#33ccff;min-height:14px";
    overlayEl.appendChild(statusEl);

    (document.body || document.documentElement).appendChild(overlayEl);
  }

  function toggleCollapse() {
    collapsed = !collapsed; // collapsed => overlay fully hidden
    updateOverlayVisibility();
  }
  function setStatus(t) {
    if (statusEl) statusEl.textContent = t || "";
  }

  function updateOverlayVisibility() {
    if (!overlayEl) return;
    overlayEl.style.display =
      domTrainSelected() && !collapsed ? "block" : "none";
  }

  // ============================================================
  // Attempt counter
  // ============================================================
  // Counts E presses since the setup last changed. Any edit resets it to 0:
  // everything the shareable code carries (ball/player launches, opponent
  // markers, delay window, shot timer) plus the G panel's variance fields and
  // goal explosion toggle, which live outside the code. Detected by polling a fingerprint each tick
  // instead of hooking every mutation site, so no edit path can skip the
  // reset. Goals and shot-timer pops leave the setup untouched, so they don't
  // reset. Its own box, not part of the overlay — Q hides the hotkey list but
  // the count stays up.
  let attemptCount = 0;
  let attemptEl = null;
  let attemptValEl = null;
  let lastSetupKey = null;

  function shotKey(s) {
    return s ? [s.ballPos.x, s.ballPos.y, s.vel.x, s.vel.y].join(",") : "-";
  }

  // The fields encodeSetup packs, plus the G panel's own params (the four
  // variance fields and the goal explosion toggle).
  function setupKey() {
    return [
      shotKey(armedShot),
      shotKey(playerShot),
      launchDelayMinMs,
      launchDelayMaxMs,
      shotTimerMs,
      oppMarkers
        .map((m) =>
          (m.vel ? [m.x, m.y, m.vel.x, m.vel.y] : [m.x, m.y]).join(","),
        )
        .join(";"),
      ballSpeedVarKmh,
      ballAngleVarDeg,
      playerSpeedVarKmh,
      playerAngleVarDeg,
      goalExplosionEnabled,
    ].join("|");
  }

  function buildAttemptCounter() {
    if (attemptEl) return;
    attemptEl = document.createElement("div");
    attemptEl.style.cssText = [
      "position:fixed",
      "left:12px",
      "top:12px",
      "z-index:2147483647",
      "font-family:monospace",
      "font-size:12px",
      "color:#fff",
      "background:rgba(0,0,0,0.65)",
      "border:1px solid rgba(255,255,255,0.25)",
      "border-radius:6px",
      "padding:6px 10px",
      "pointer-events:none",
      "user-select:none",
      "display:none",
    ].join(";");

    const lbl = document.createElement("span");
    lbl.textContent = "ATTEMPTS";
    lbl.style.cssText = "font-weight:bold;opacity:0.85;margin-right:8px";

    attemptValEl = document.createElement("span");
    attemptValEl.textContent = String(attemptCount);
    attemptValEl.style.cssText =
      "font-size:16px;font-weight:bold;color:#ffcc00;vertical-align:middle";

    attemptEl.appendChild(lbl);
    attemptEl.appendChild(attemptValEl);
    (document.body || document.documentElement).appendChild(attemptEl);
  }

  function setAttemptCount(n) {
    attemptCount = n;
    if (attemptValEl) attemptValEl.textContent = String(n);
  }

  // Driven each tick: reset on any setup edit, then show/hide with train mode.
  function updateAttemptCounter() {
    const key = setupKey();
    if (key !== lastSetupKey) {
      lastSetupKey = key;
      setAttemptCount(0);
    }
    if (attemptEl)
      attemptEl.style.display = domTrainSelected() ? "block" : "none";
  }

  // ============================================================
  // Update parameters panel (G): shot randomization, launch delay, goal
  // explosion
  // ============================================================
  let settingsEl = null;
  // Built rows: [{ field, slider, box }], or [{ field, checkbox }] for a bool
  // field — kept so a pasted setup code can push its values back into the
  // inputs.
  const settingsRows = [];

  // Each spec: label, current getter, setter, slider max (clamps slider only —
  // the numeric box is uncapped unless the spec sets `limit`), slider step.
  // bool:true renders a single checkbox instead and ignores max/step.
  const PARAM_FIELDS = [
    {
      label: "Ball speed ± (km/h)",
      get: () => ballSpeedVarKmh,
      set: (v) => (ballSpeedVarKmh = v),
      max: 100,
      step: 5,
    },
    {
      label: "Ball angle ± (°)",
      get: () => ballAngleVarDeg,
      set: (v) => (ballAngleVarDeg = v),
      max: 45,
      limit: MAX_ANGLE_VAR_DEG,
      step: 1,
    },
    {
      label: "Player speed ± (km/h)",
      get: () => playerSpeedVarKmh,
      set: (v) => (playerSpeedVarKmh = v),
      max: 50,
      step: 5,
    },
    {
      label: "Player angle ± (°)",
      get: () => playerAngleVarDeg,
      set: (v) => (playerAngleVarDeg = v),
      max: 45,
      limit: MAX_ANGLE_VAR_DEG,
      step: 1,
    },
    {
      // Every E draws a fresh delay from [min, max]. Equal values = fixed.
      label: "Launch delay min (ms)",
      get: () => launchDelayMinMs,
      set: (v) => (launchDelayMinMs = v),
      max: 5000,
      step: 50,
    },
    {
      label: "Launch delay max (ms)",
      get: () => launchDelayMaxMs,
      set: (v) => (launchDelayMaxMs = v),
      max: 5000,
      step: 50,
    },
    {
      // Counts from the launch, not the E press. 0 = never pops.
      label: "Shot timer (ms, 0=off)",
      get: () => shotTimerMs,
      set: (v) => (shotTimerMs = v),
      max: 10000,
      step: 50,
    },
    {
      // Off = balls cross the goal lines and stay in play.
      label: "Goal explosion",
      bool: true,
      get: () => goalExplosionEnabled,
      set: (v) => (goalExplosionEnabled = v),
    },
    {
      // On = E drops the persistent decals at half the min launch delay (at once
      // without a player launch). Switching it off brings them straight back.
      label: "Hide arrows in play",
      bool: true,
      get: () => hideArrowsInPlay,
      set: (v) => {
        hideArrowsInPlay = v;
        if (!v) showDecals();
      },
    },
  ];

  // A field's value is always floored at 0; `max` only bounds the slider thumb,
  // so a field needs `limit` to also bound what can be typed into the box.
  function clampField(field, v) {
    return Math.min(
      Math.max(0, v),
      field.limit == null ? Infinity : field.limit,
    );
  }

  function buildSettings() {
    if (settingsEl) return;
    settingsEl = document.createElement("div");
    settingsEl.style.cssText = [
      "position:fixed",
      "left:12px",
      "bottom:220px",
      "z-index:2147483647",
      "font-family:monospace",
      "font-size:12px",
      "color:#fff",
      "background:rgba(0,0,0,0.8)",
      "border:1px solid rgba(255,255,255,0.25)",
      "border-radius:6px",
      "padding:8px 10px",
      "pointer-events:auto",
      "user-select:none",
      "display:none",
    ].join(";");

    const title = document.createElement("div");
    title.textContent = "UPDATE PARAMETERS  (G to close)";
    title.style.cssText = "font-weight:bold;margin-bottom:6px;opacity:0.85";
    settingsEl.appendChild(title);

    for (const field of PARAM_FIELDS) {
      const row = document.createElement("div");
      row.style.cssText =
        "display:flex;align-items:center;gap:8px;margin-bottom:4px";

      const lbl = document.createElement("span");
      lbl.textContent = field.label;
      lbl.style.cssText = "min-width:170px";

      if (field.bool) {
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = !!field.get();
        checkbox.style.cssText = "margin:0;cursor:pointer";
        checkbox.addEventListener("change", () => field.set(checkbox.checked));
        row.appendChild(lbl);
        row.appendChild(checkbox);
        settingsEl.appendChild(row);
        settingsRows.push({ field, checkbox });
        continue;
      }

      const slider = document.createElement("input");
      slider.type = "range";
      slider.min = "0";
      slider.max = String(field.max);
      slider.step = String(field.step);
      slider.value = String(field.get());
      slider.style.cssText = "width:120px";

      const box = document.createElement("input");
      box.type = "number";
      box.min = "0";
      if (field.limit != null) box.max = String(field.limit);
      box.step = String(field.step);
      box.value = String(field.get());
      box.style.cssText =
        "width:66px;background:#111;color:#fff;border:1px solid rgba(255,255,255,0.3);border-radius:3px;padding:1px 3px;font-family:monospace";

      // Two-way bind: slider drag -> box + state; box input -> slider + state.
      slider.addEventListener("input", () => {
        const v = clampField(field, parseFloat(slider.value) || 0);
        field.set(v);
        box.value = String(v);
      });
      box.addEventListener("input", () => {
        const v = clampField(field, parseFloat(box.value) || 0);
        field.set(v);
        slider.value = String(v); // slider clamps its own thumb to [0, max]
      });
      // Typing is never interrupted: `input` only clamps the state, so the box
      // text is normalized once the edit is committed (blur / Enter).
      box.addEventListener("change", () => {
        box.value = String(clampField(field, parseFloat(box.value) || 0));
      });

      row.appendChild(lbl);
      row.appendChild(slider);
      row.appendChild(box);
      settingsEl.appendChild(row);
      settingsRows.push({ field, slider, box });
    }

    (document.body || document.documentElement).appendChild(settingsEl);
  }

  // Pull every input back from state. The panel is built once, so a setup code
  // pasted afterwards (V) would otherwise leave stale delay/timer values shown.
  function syncSettingsInputs() {
    for (const { field, slider, box, checkbox } of settingsRows) {
      const v = field.get();
      if (checkbox) {
        checkbox.checked = !!v;
        continue;
      }
      slider.value = String(v);
      box.value = String(v);
    }
  }

  function openSettings() {
    // Leaving any placement flow; SETTINGS pins the player via the step hook.
    placedBallPos = null;
    placedPlayerPos = null;
    state = State.SETTINGS;
    buildSettings();
    syncSettingsInputs();
    setStatus("Update parameters — G/ESC to close");
  }
  function closeSettings() {
    if (state === State.SETTINGS) {
      state = State.IDLE;
      panelDrag = null; // panel can close mid-drag (G/ESC, or train mode ending)
      setStatus("");
    }
  }

  // Panel is shown iff we're in SETTINGS state (so entering R/T/F/etc. from an
  // open panel hides it automatically). Driven each tick.
  function updateSettingsVisibility() {
    if (!settingsEl) return;
    settingsEl.style.display =
      state === State.SETTINGS && domTrainSelected() ? "block" : "none";
  }

  // ============================================================
  // Main loop
  // ============================================================
  function tick() {
    updateTrainLatch();
    tagBodies();
    if (trainerActive()) {
      redraw();
      updateSpawnedSprites();
    } else {
      if (state === State.SETTINGS) closeSettings();
      showDecals(); // leaving a match must not strand a pending/active hide
      if (liveGfx) {
        liveGfx.clear();
        if (armedGfx) armedGfx.clear();
      }
    }
    updateOverlayVisibility();
    updateSettingsVisibility();
    updateAttemptCounter();
    requestAnimationFrame(tick);
  }

  // ============================================================
  // Boot
  // ============================================================
  function boot() {
    if (!document.body) {
      setTimeout(boot, 50);
      return;
    }
    buildOverlay();
    buildAttemptCounter();
    updateOverlayVisibility();
  }

  hookPlanck();
  hookPIXI();
  boot();
  requestAnimationFrame(tick);
  log("loaded");
})();
