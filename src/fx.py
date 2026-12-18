"""Render a stereo sound-effects stem for the 450-frame launch shot."""


import numpy as np

sr = 48000
N = 360000
rng = np.random.default_rng(53947)
dry = np.zeros((N, 2))


def timebase(duration):
    return np.arange(round(duration * sr)) / sr


def ramp(t, a, b):
    u = np.clip((t-a)/(b-a), 0, 1)
    return u*u*(3-2*u)


def pulse(t, center, width):
    return np.exp(-0.5 * ((t-center)/width)**2)


def texture(t, lo, hi):
    # Band-limited, aperiodic turbulent noise. Zero phase within a padded crop.
    n = 1 << (len(t)+2047).bit_length()
    f = np.fft.rfftfreq(n, 1/sr)
    mask = (f/(lo+1e-8))**4 / (1+(f/(lo+1e-8))**4)
    mask /= 1+(f/hi)**4
    x = np.fft.irfft(np.fft.rfft(rng.standard_normal(n))*mask)[1024:1024+len(t)]
    return x / (x.std()+1e-8)


def add(at, x, pan=0):
    i = round(sr*at)
    dry[i:i+len(x), 0] += x*np.sqrt(1-pan)
    dry[i:i+len(x), 1] += x*np.sqrt(1+pan)


def air(at, t, lo, hi, env, spread=0.4, pan=0):
    x = texture(t, lo, hi)
    side = texture(t, lo, hi)
    add(at, x*env*np.sqrt(1-spread**2), pan)
    add(at, side*env*spread/np.sqrt(2), -1)
    add(at, -side*env*spread/np.sqrt(2), 1)


def clack(at, level, pan, scale):
    # Short impact, plastic body and the key returning to the stop.
    t = timebase(.18*scale)
    a = t / scale
    env = ramp(a, 0, .00015) * ramp(a, .17, .12)
    x = .15*texture(t, 1800/scale, 7100/scale)*np.exp(-a/.0024)
    x += .105*texture(t, 420/scale, 1800/scale)*np.exp(-a/.0065)
    x += .09*texture(t, 170/scale, 520/scale)*np.exp(-a/.0125)
    add(at, level*x*env, pan)
    y = .102*texture(t, 1100/scale, 4600/scale)*np.exp(-a/.0036)
    y += .06*texture(t, 310/scale, 1400/scale)*np.exp(-a/.0088)
    add(at+.013*scale, level*y*env, -.5*pan)


clack(.16, .9, -.09, .94)
clack(.60, 1.12, .05, 1.42)
t = timebase(.53)
air(.602, t, 135, 1700, .035*ramp(t, 0, .014)*np.exp(-t/.11)*ramp(t, .53, .42))

# Wind pressure builds, followed by broadband airflow passing the listener.
t = timebase(1.75)
u = t / t[-1]
awake = ramp(u, 0, .25)*ramp(u, 1, .974)
air(.72, t, 33, 115, awake*(.012+.069*u**1.9), .1)
air(.72, t, 100, 420, awake*(.007+.048*u**2.2), .34)
air(.72, t, 380, 1930, awake*(.001+.042*u**3.3), .54)
air(.72, t, 1920, 9500, awake*.017*u**4.8, .6)
for center, width, pan, strength in [
    (1.09,.11,-.67,.018),(1.58,.095,.68,.028),(1.91,.065,-.72,.038),
    (2.22,.048,.77,.042),(2.382,.032,-.38,.049)]:
    rel = t+.72-center
    p = pan * (2*ramp(rel, -2*width, 2*width)-1)
    air(.72, t, 80, 780, awake*pulse(rel, 0, width)*strength, .28, p)
    air(.72, t, 840, 4900, awake*pulse(rel, -.44*width, .61*width)*strength*.38, .38, p)

# Ignition: pressure impulse, turbulent exhaust, debris and diffuse reflections.
t = timebase(2.87)
micro = ramp(t, 0, .00025)
body = ramp(t, 0, .0033)*ramp(t, 2.82, 2.28)
shock = .76*(pulse(t,.008,.0036)-.5*pulse(t,.019,.0072))
shock += .34*(pulse(t,.031,.005)-.5*pulse(t,.047,.01))
add(2.79, shock*micro)
air(2.79, t, 35, 106, .227*body*np.exp(-t/.37), .092)
air(2.79, t, 90, 337, .127*body*np.exp(-t/.25), .22)
air(2.79, t, 260, 1800, .124*micro*np.exp(-t/.105), .37)
air(2.79, t, 1400, 8100, .102*micro*np.exp(-t/.042), .51)
air(2.79, t, 430, 5200, .039*ramp(t,0,.046)*np.exp(-t/.35)*body, .61)
air(2.79, t, 160, 1140, .044*ramp(t,0,.095)*np.exp(-t/.54)*body, .55)
for i in range(21):
    delay = rng.uniform(.017, .44)
    z = timebase(.057)
    snap = texture(z, 2400, 9200)*np.exp(-z/.0023)*ramp(z, 0, .0003)
    add(2.79+delay, snap*.034*np.exp(-delay/.19), rng.uniform(-.91,.91))

# Gentle movement as the wordmark settles; a tiny switch latches at the end.
t = timebase(.87)
pan = 1.38*ramp(t, 0, .77)-.69
env = pulse(t, .36, .153)*ramp(t,0,.19)*ramp(t,.87,.60)
air(3.63, t, 130, 790, .036*env, .28, pan)
air(3.63, t, 610, 4800, .015*env, .48, pan)
air(3.63, t, 3300, 9500, .005*env, .59, pan)
clack(6.16, .34, .1, .89)

# Early room reflections, then a precise gate around the cut to black.
mix = dry.copy()
for ch in (0, 1):
    for delay in [.013,.024,.037,.053,.077,.102,.151,.214,.326]:
        i = int(sr*delay*rng.uniform(.87, 1.13))
        mix[i:,ch] += dry[:-i,1-ch]*rng.choice([-1,1])*.124*np.exp(-delay/.106)
t = np.arange(N)/sr
mix *= (ramp(t,2.469,2.429)+ramp(t,2.777,2.785))[:,None]
mix *= ramp(t,6.65,6.44)[:,None]
mix = np.tanh(1.42*mix)
mix *= 10**(-2.65/20)/np.max(abs(mix))
pcm = np.round(32767*mix).astype('<i2')
