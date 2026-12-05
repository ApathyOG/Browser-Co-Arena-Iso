// The character's look and animations: an armored knight built from simple
// 3D pieces.
//
// Pieces are in the character's own space: u points forward, v points to the
// character's left, z is up, and (0, 0, 0) is the ground under their center.
// Each piece is { shape, u, v, z, du, dv, dz, part }:
//   shape  'box', 'cyl' (rounded, fills the box's footprint) or 'pyr' (pyramid)
//   u,v,z  min corner of its bounding box; du,dv,dz its size
//   part   material name; the Renderer picks the colour
// The Renderer rotates pieces to the facing direction.
//
// `anim` describes the current pose:
//   walkPhase  stride cycle angle (radians), advances with distance walked
//   walkAmount 0 = standing still, 1 = full stride
//   air        null on the ground, 'rise' going up, 'fall' coming down
//   attackT    null, or 0..1 through the slash animation
// (Knocked-out characters use the standing pose; the Renderer tips it over.)

const ATTACK_WINDUP = 0.35; // fraction of the attack spent raising the sword

function buildCharacterBoxes(anim) {
  const pieces = [];
  const add = (shape, u, v, z, du, dv, dz, part) =>
    pieces.push({ shape, u, v, z, du, dv, dz, part });
  // Rounded piece centred on (cu, cv).
  const cyl = (cu, cv, z, du, dv, dz, part) =>
    add('cyl', cu - du / 2, cv - dv / 2, z, du, dv, dz, part);

  const striking = anim.attackT !== null && anim.attackT >= ATTACK_WINDUP;
  const windingUp = anim.attackT !== null && !striking;
  const crouch = striking ? 0.08 : 0; // drop into the strike
  const lean = striking ? 0.07 : 0;   // and lean forward

  // --- Legs: plate greaves over the shins, mail on the thighs, steel boots ---
  for (const side of [1, -1]) {
    const v = side * 0.09;
    const phase = anim.walkPhase + (side > 0 ? 0 : Math.PI);
    let swing = Math.sin(phase) * 0.13 * anim.walkAmount;
    let lift = Math.max(0, Math.cos(phase)) * 0.06 * anim.walkAmount;
    let shin = 0.25;

    if (anim.air === 'rise') {
      swing = side > 0 ? 0.08 : -0.06; // knees up
      lift = side > 0 ? 0.16 : 0.08;
      shin = 0.16;
    } else if (anim.air === 'fall') {
      swing = side > 0 ? 0.04 : -0.04;
      lift = 0.02;
    } else if (striking) {
      swing = side > 0 ? 0.12 : -0.1; // lunge stance
      shin -= crouch;
    }

    add('box', -0.07 + swing, v - 0.065, lift, 0.22, 0.13, 0.08, 'darkSteel'); // sabaton
    cyl(swing, v, lift + 0.08, 0.13, 0.13, shin, 'steel');                    // greave
    cyl(swing * 0.6, v, lift + 0.08 + shin, 0.14, 0.14, 0.2, 'mail');        // thigh
  }

  const hipZ = 0.52 - crouch;
  // --- Hips and body ---
  cyl(lean * 0.4, 0, hipZ - 0.04, 0.27, 0.37, 0.14, 'mail');           // mail skirt
  cyl(lean * 0.6, 0, hipZ + 0.09, 0.26, 0.36, 0.05, 'leather');         // belt
  cyl(lean, 0, hipZ + 0.13, 0.27, 0.38, 0.35, 'steel');                 // breastplate
  add('box', 0.115 + lean, -0.1, hipZ - 0.04, 0.035, 0.2, 0.46, 'team'); // tabard
  cyl(lean, 0, hipZ + 0.48, 0.15, 0.17, 0.05, 'darkSteel');             // gorget

  // --- Helmet: rounded with a pointed top, visor slit and a team crest ---
  const headU = lean * 1.3, headZ = hipZ + 0.52;
  cyl(headU, 0, headZ, 0.25, 0.24, 0.2, 'steel');
  add('pyr', headU - 0.125, -0.12, headZ + 0.2, 0.25, 0.24, 0.09, 'steel');
  add('box', headU + 0.11, -0.075, headZ + 0.09, 0.025, 0.15, 0.03, 'visor');
  add('box', headU - 0.11, -0.02, headZ + 0.22, 0.2, 0.04, 0.12, 'team');

  // --- Arms: pauldrons, mail upper arms, plate forearms, gauntlets ---
  const shoulderZ = hipZ + 0.44;
  for (const side of [1, -1]) {
    const v = side * 0.24;
    const swordArm = side < 0;
    const legPhase = anim.walkPhase + (side > 0 ? 0 : Math.PI);
    const swing = -Math.sin(legPhase) * 0.12 * anim.walkAmount + lean;

    add('pyr', lean - 0.1, v - 0.085, shoulderZ - 0.02, 0.2, 0.17, 0.1, 'steel'); // pauldron
    cyl(lean, v, shoulderZ - 0.06, 0.2, 0.17, 0.06, 'team');                    // pauldron trim

    if (swordArm && windingUp) {
      // Sword raised up and back over the shoulder.
      cyl(-0.05, v, shoulderZ - 0.04, 0.1, 0.1, 0.42, 'steel');
      add('box', -0.12, v - 0.06, shoulderZ + 0.36, 0.1, 0.12, 0.03, 'darkSteel'); // crossguard
      add('box', -0.09, v - 0.02, shoulderZ + 0.39, 0.04, 0.04, 0.46, 'blade');
    } else if (swordArm && striking) {
      // Arm swung forward and down, blade driven into the ground in front.
      add('box', lean, v - 0.05, shoulderZ - 0.14, 0.44, 0.1, 0.1, 'steel');
      add('box', 0.4 + lean, v - 0.06, shoulderZ - 0.16, 0.1, 0.12, 0.03, 'darkSteel');
      add('box', 0.43 + lean, v - 0.02, 0.04, 0.04, 0.04, shoulderZ - 0.2, 'blade');
    } else if (anim.air === 'rise') {
      cyl(0, v, shoulderZ - 0.04, 0.1, 0.1, 0.42, 'steel'); // arms up
    } else if (anim.air === 'fall') {
      // Arms out to the sides for balance.
      add('box', -0.05, side > 0 ? v - 0.02 : v - 0.38, shoulderZ - 0.1, 0.1, 0.4, 0.1, 'steel');
    } else {
      cyl(swing * 0.5, v, shoulderZ - 0.26, 0.1, 0.1, 0.22, 'mail');   // upper arm
      cyl(swing, v, hipZ + 0.02, 0.11, 0.11, 0.2, 'steel');            // forearm
      cyl(swing, v, hipZ - 0.05, 0.1, 0.1, 0.07, 'darkSteel');         // gauntlet
      if (swordArm) {
        // Sword held point-down at the side.
        add('box', swing - 0.05, v - 0.06, hipZ - 0.09, 0.1, 0.12, 0.03, 'darkSteel');
        add('box', swing - 0.02, v - 0.02, 0.06, 0.04, 0.04, hipZ - 0.15, 'blade');
      }
    }
  }

  return pieces;
}
