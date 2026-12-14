// Tiles: round tiles with a curved blade that turn and open to let backlight through, forming figures
// Patterns: 0 cycle, 1 rings, 2 flower, 3 triangle, 4 wave, 5 flow
// controls: pattern, glow, warmth
// category: Abstract

//!PARAM speed
//!DESC Speed
//!TYPE DYNAMIC float
//!MINIMUM 0.0
//!MAXIMUM 4.0
1.0

//!PARAM pattern
//!DESC Figure
//!TYPE DYNAMIC int
//!MINIMUM 0
//!MAXIMUM 5
0

//!PARAM rows
//!DESC Rows
//!TYPE DYNAMIC int
//!MINIMUM 2
//!MAXIMUM 10
6

//!PARAM glow
//!DESC Glow
//!TYPE DYNAMIC float
//!MINIMUM 0.0
//!MAXIMUM 1.0
0.6

//!PARAM hue
//!DESC Colour
//!TYPE DYNAMIC float
//!MINIMUM 0.0
//!MAXIMUM 1.0
0.64

//!PARAM hue2
//!DESC Second colour
//!TYPE DYNAMIC float
//!MINIMUM 0.0
//!MAXIMUM 1.0
0.08

//!PARAM warmth
//!DESC Second colour amount
//!TYPE DYNAMIC float
//!MINIMUM 0.0
//!MAXIMUM 1.0
0.0

// One figure at tile centre p (wall units: y -0.5..0.5, x scaled by ASPECT).
// Returns (light 0..1, blade direction x, blade direction y).
vec3 tile_figure(int f, vec2 p, float t) {
    float r = length(p);
    float th = atan(p.y, p.x);
    vec2 out_ = r > 0.001 ? p / r : vec2(1.0, 0.0);
    if (f == 1) {
        // Rings travelling out from the centre
        float ph = fract(r * 1.6 - t * 0.35);
        float lit = smoothstep(0.32, 0.0, abs(ph - 0.5) * 2.0 - 0.35);
        lit *= smoothstep(1.4, 0.3, r);
        return vec3(lit, out_);
    }
    // The flower repeats three times across the wide wall
    vec2 pp = vec2(mod(p.x + 0.5, 1.0) - 0.5, p.y);
    if (f == 2) { p = pp; r = length(p); th = atan(p.y, p.x); out_ = r > 0.001 ? p / r : vec2(1.0, 0.0); }
    if (f == 2) {
        // Six-petal flower around a bright core, slowly turning
        float k = 0.33 + 0.07 * cos(6.0 * (th - t * 0.25)) + 0.03 * sin(t * 0.9);
        float ring = exp(-pow((r - k) / 0.07, 2.0));
        float core = exp(-pow(r / 0.11, 2.0));
        float a = th + 0.6 * sin(6.0 * (th - t * 0.25));
        return vec3(max(ring, core), cos(a), sin(a));
    }
    if (f == 3) {
        // Rotating, breathing triangle outline with a dim fill
        float a = t * 0.2;
        vec2 q = mat2(cos(a), -sin(a), sin(a), cos(a)) * p;
        float size = 0.46 + 0.04 * sin(t * 0.7);
        float d = -1e9;
        for (int i = 0; i < 3; i++) {
            float ang = float(i) * 2.0943951 + 1.5707963;
            d = max(d, dot(q, vec2(cos(ang), sin(ang))));
        }
        d -= size * 0.5;
        float lit = max(exp(-pow(d / 0.09, 2.0)), 0.18 * step(d, 0.0));
        return vec3(lit, out_);
    }
    if (f == 4) {
        // A wave rolling across: tiles turn with it as it passes
        float ph = p.x * 2.2 - t * 1.4 + 0.8 * sin(p.y * 4.0 + t * 0.5);
        float lit = pow(0.5 + 0.5 * sin(ph), 2.0);
        return vec3(lit, cos(ph * 0.5), sin(ph * 0.5));
    }
    // Flow: a slow current; blades follow it, light drifts in patches
    float n = noise(p * 1.6 + vec2(t * 0.15, -t * 0.08));
    float a = n * 6.2831853 + t * 0.2;
    vec2 pr = mat2(0.8, -0.6, 0.6, 0.8) * p;
    float m = 0.65 * noise(pr * 1.3 - vec2(t * 0.12, 0.0) + 7.3) + 0.35 * noise(pr * 2.7 + vec2(0.0, t * 0.1));
    float lit = smoothstep(0.42, 0.68, m);
    return vec3(lit, cos(a), sin(a));
}

// Light and blade direction for the tile at p, cross-fading figures in cycle mode
vec3 tile_state(vec2 p, float t) {
    if (pattern != 0) return tile_figure(pattern, p, t);
    float hold = 9.0;
    float k = t / hold;
    float i = floor(k);
    int fa = 1 + int(mod(i, 5.0));
    int fb = 1 + int(mod(i + 1.0, 5.0));
    float m = smoothstep(0.7, 1.0, fract(k));
    vec3 A = tile_figure(fa, p, t);
    vec3 B = tile_figure(fb, p, t);
    vec2 dir = mix(A.yz, B.yz, m);
    float l = length(dir);
    return vec3(mix(A.x, B.x, m), l > 0.001 ? dir / l : vec2(1.0, 0.0));
}

vec3 visual(vec2 uv, float t) {
    float n = float(rows);
    vec2 g = vec2((uv.x - 0.5) * ASPECT, uv.y - 0.5) * n;
    float R = 0.46;
    float row = floor(g.y + 0.5);
    float halo = 0.0;      // wide light spilling from open tiles nearby
    float flare = 0.0;     // tight bright glow right around each opening
    float tileLit = 0.0;   // how open this pixel's own tile is
    float crescent = 0.0;  // 1 inside the open crescent
    float leak = 0.0;      // hottest along the blade
    float blade = 1.0;     // 0 on the blade's dark edge
    float rim = 1.0;       // 0 on the tile's outline
    float inDisc = 0.0;
    float aa = 1.5 * n / RES.y;
    for (int dy = -1; dy <= 1; dy++) {
        float ry = row + float(dy);
        float off = 0.5 * mod(ry, 2.0);
        float cx = floor(g.x - off + 0.5);
        for (int dx = -1; dx <= 1; dx++) {
            vec2 c = vec2(cx + float(dx) + off, ry);
            vec3 st = tile_state(c / n, t);
            float lit = clamp(st.x, 0.0, 1.0);
            vec2 d = st.yz;
            vec2 q = g - c;
            q = vec2(dot(q, d), dot(q, vec2(-d.y, d.x)));
            // The blade is an arc of a same-sized circle shifted along the
            // blade direction; the crescent between it and the rim opens up
            float open = mix(0.12, 1.05, lit) * R;
            float dDisc = length(q) - R;
            float dBlade = length(q - vec2(open, 0.0)) - R;
            float sdf = max(dDisc, -dBlade);
            float l2 = lit * lit;
            // Fades out before the 3x3 search ends, so no seams between cells
            float reach = smoothstep(1.3, 0.5, length(g - c));
            halo += l2 * exp(-max(sdf, 0.0) * 1.6) * reach;
            flare += l2 * exp(-max(sdf, 0.0) * 9.0);
            if (dDisc < 0.0) {
                inDisc = 1.0;
                tileLit = lit;
                crescent = smoothstep(aa, -aa, sdf);
                leak = exp(-abs(dBlade) * 8.0);
                blade = smoothstep(0.01, 0.03, abs(dBlade));
                rim = smoothstep(0.0, 0.025, -dDisc);
            }
        }
    }
    // The figure itself, sampled at this pixel: the soft backlight behind the tiles
    float back = clamp(tile_state(g / n, t).x, 0.0, 1.0);

    // Colour: the chosen hue, the second colour over one side
    vec2 w = uv - 0.5;
    float side = smoothstep(-0.3, 0.3, w.x * 0.8 - w.y + 0.3 * sin(t * 0.2));
    vec3 cool = hsv2rgb(vec3(hue, 0.85, 1.0));
    vec3 warm = hsv2rgb(vec3(hue2, 0.75, 1.0));
    vec3 base = mix(cool, warm, warmth * (1.0 - side));

    // Surfaces (what the tiles look like in the light)
    float face = 0.02 + 0.25 * tileLit * tileLit;
    float hole = tileLit * (2.0 + 4.0 * leak);
    float e = inDisc > 0.5 ? mix(face, hole, crescent) * rim : 0.0;
    e *= mix(0.05, 1.0, blade);
    // Emitted light, added on top of everything: a hot flare around each
    // opening and a wide bloom from the whole figure washing over the wall,
    // the blades and the neighbouring tiles
    float emit = glow * (1.3 * flare + 0.45 * min(halo, 4.0) + 0.6 * back);
    e += emit;
    // Hot light burns to white, dim light keeps its colour
    vec3 col = base * e + vec3(1.0) * max(e - 0.9, 0.0) * 0.5;
    return 1.0 - exp(-col * 1.4);
}
