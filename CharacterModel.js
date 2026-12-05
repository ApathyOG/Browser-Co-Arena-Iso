// The character's look and animations, as a list of boxes.
//
// Boxes are in the character's own space: u points forward, v points to the
// character's left, z is up, and (0, 0, 0) is the ground under their center.
// Each box is { u, v, z, du, dv, dz, part } where (u, v, z) is its min corner.
// The Renderer rotates them to the facing direction and picks colours by part.
//
// `anim` describes the current pose:
//   walkPhase  stride cycle angle (radians), advances with distance walked
//   walkAmount 0 = standing still, 1 = full stride
//   air        null on the ground, 'rise' going up, 'fall' coming down
//   attackT    null, or 0..1 through the slash animation
//   knockedOut lying on their back

const ATTACK_WINDUP = 0.35; // fraction of the attack spent raising the arm

function buildCharacterBoxes(anim) {
  const boxes = [];
  const box = (u, v, z, du, dv, dz, part) => boxes.push({ u, v, z, du, dv, dz, part });

  const striking = anim.attackT !== null && anim.attackT >= ATTACK_WINDUP;
  const windingUp = anim.attackT !== null && !striking;
  // Body drops a little into the strike and leans forward.
  const crouch = striking ? 0.08 : 0;
  const lean = striking ? 0.07 : 0;

  // --- Legs and feet ---
  for (const side of [1, -1]) {
    const v = side * 0.09 - 0.065;
    const phase = anim.walkPhase + (side > 0 ? 0 : Math.PI);
    let swing = Math.sin(phase) * 0.13 * anim.walkAmount;
    let lift = Math.max(0, Math.cos(phase)) * 0.06 * anim.walkAmount;
    let legZ = 0.06, legH = 0.47;

    if (anim.air === 'rise') {
      // Knees pulled up: one leg forward, one back.
      swing = side > 0 ? 0.08 : -0.06;
      lift = side > 0 ? 0.16 : 0.08;
      legH = 0.36;
    } else if (anim.air === 'fall') {
      swing = side > 0 ? 0.04 : -0.04;
      lift = 0.02;
    } else if (striking) {
      swing = side > 0 ? 0.12 : -0.1; // lunge stance
      legH -= crouch;
    }

    box(-0.06 + swing, v, legZ + lift, 0.12, 0.13, legH, 'pants');
    box(-0.06 + swing, v, lift, 0.21, 0.13, 0.07, 'shoes');
  }

  const hipZ = 0.53 - crouch;
  // --- Hips, torso, neck ---
  box(-0.08 + lean * 0.5, -0.16, hipZ, 0.16, 0.32, 0.12, 'pants');
  box(-0.09 + lean, -0.18, hipZ + 0.1, 0.18, 0.36, 0.38, 'shirt');
  box(-0.035 + lean, -0.04, hipZ + 0.48, 0.07, 0.08, 0.05, 'skin');

  // --- Head with hair and eyes (the eyes show which way they're facing) ---
  const headU = -0.1 + lean * 1.3, headZ = hipZ + 0.52;
  box(headU, -0.1, headZ, 0.2, 0.2, 0.21, 'skin');
  box(headU - 0.015, -0.11, headZ + 0.16, 0.19, 0.22, 0.08, 'hair');
  box(headU - 0.02, -0.11, headZ + 0.03, 0.05, 0.22, 0.15, 'hair');
  box(headU + 0.2, 0.03, headZ + 0.1, 0.012, 0.035, 0.04, 'eyes');
  box(headU + 0.2, -0.065, headZ + 0.1, 0.012, 0.035, 0.04, 'eyes');

  // --- Arms (right arm is the sword arm) ---
  const shoulderZ = hipZ + 0.45;
  for (const side of [1, -1]) {
    const v = side * 0.235 - 0.05;
    const swordArm = side < 0;
    const legPhase = anim.walkPhase + (side > 0 ? 0 : Math.PI);
    const swing = -Math.sin(legPhase) * 0.12 * anim.walkAmount; // opposite to the leg

    if (swordArm && windingUp) {
      // Sword raised up and back over the shoulder.
      box(-0.1, v, shoulderZ, 0.1, 0.1, 0.4, 'sleeve');
      box(-0.12, v + 0.03, shoulderZ + 0.38, 0.04, 0.04, 0.42, 'blade');
    } else if (swordArm && striking) {
      // Arm swung forward and down, blade sweeping to the ground in front.
      box(0.0 + lean, v, shoulderZ - 0.12, 0.42, 0.1, 0.1, 'sleeve');
      box(0.42 + lean, v + 0.03, 0.05, 0.05, 0.04, shoulderZ - 0.1, 'blade');
    } else if (anim.air === 'rise') {
      box(-0.05, v, shoulderZ - 0.02, 0.1, 0.1, 0.4, 'sleeve'); // arms up
    } else if (anim.air === 'fall') {
      // Arms out to the sides for balance.
      const out = side > 0 ? v : v - 0.32;
      box(-0.05, out, shoulderZ - 0.08, 0.1, 0.42, 0.1, 'sleeve');
    } else {
      box(-0.05 + swing + lean, v, hipZ + 0.02, 0.1, 0.1, 0.43, 'sleeve');
      box(-0.04 + swing + lean, v + 0.01, hipZ - 0.04, 0.08, 0.08, 0.07, 'skin'); // hand
    }
  }

  if (anim.knockedOut) return boxes.map(layFlat);
  return boxes;
}

// Tip a box over onto the character's back: height becomes length along -u.
function layFlat(b) {
  return {
    u: 0.65 - (b.z + b.dz),
    v: b.v,
    z: b.u + 0.13,
    du: b.dz,
    dv: b.dv,
    dz: b.du,
    part: b.part,
  };
}
