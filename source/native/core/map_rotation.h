#pragma once

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <vector>

// Piecewise-linear lon/lat interpolation has a constant derivative per segment.
// Use the same local tangent-plane scale as minimap speed, including dateline wrap.
struct MapDisplacement {
    double east, north; // metres

    static MapDisplacement between(double lon0, double lat0, double lon1, double lat1) {
        const double dx = std::remainder(lon1 - lon0, 360.) * 111320. * std::cos((lat0 + lat1) * .008726646259971648);
        return {dx, (lat1 - lat0) * 110540.};
    }
};

class MapRotation {
public:
    // Clockwise degrees from north. The initial angle belongs to the track,
    // never to the last frame that happened to be displayed.
    template<class PointAt>
    MapRotation(std::size_t count, PointAt point, const std::vector<double>& fixes, double initial = 0.) {
        if (!count) return;
        knots.reserve(count);
        auto a = point(0);
        auto next = std::upper_bound(fixes.begin(), fixes.end(), a.time);
        double angle = std::fmod(std::fmod(initial, 360.) + 360., 360.);
        for (std::size_t i = 1; i < count; ++i) {
            const auto b = point(i);
            const double span = b.time - a.time;
            if (span > 0.) {
                // The fitted curve can be dense even during an outage.
                while (next != fixes.end() && *next <= a.time) ++next;
                constexpr double max_gap_ms = 10000.;
                const bool gap = next != fixes.begin() && next != fixes.end() && *next - *(next - 1) > max_gap_ms;
                const auto d = MapDisplacement::between(a.x, a.y, b.x, b.y);
                const double east = d.east * 1000. / span, north = d.north * 1000. / span;
                // Reject drift below 0.3 m/s and trust the course fully from 2 m/s.
                const double confidence = gap || span > max_gap_ms ? 0. :
                    std::clamp((std::hypot(east, north) - .3) / 1.7, 0., 1.);
                const double target = std::atan2(east, north) * 57.29577951308232;
                knots.push_back({a.time, angle, std::remainder(target - angle, 360.), confidence});
                angle = knots.back().at(b.time);
            }
            a = b;
        }
        knots.push_back({a.time, angle, 0., 0.});
    }

    double at(double time) const {
        if (knots.empty()) return 0.;
        const auto right = std::upper_bound(knots.begin(), knots.end(), time,
            [](double t, const Knot& knot) { return t < knot.time; });
        return right == knots.begin() ? knots.front().angle : (right - 1)->at(time);
    }

private:
    struct Knot {
        double time, angle, delta, confidence;

        double at(double timestamp) const {
            if (!(confidence > 0.) || timestamp <= time) return angle;
            constexpr double max_rate = 60.; // degrees per second
            constexpr double response = .5; // seconds
            const double seconds = (timestamp - time) / 1000. * confidence;
            // Exact integration of a rate-limited first-order response. Run at
            // the cap until the remaining angle fits the exponential tail.
            const double linear = std::max(0., std::abs(delta) / max_rate - response);
            const double limit = max_rate * std::min(seconds, linear);
            double step = std::clamp(delta, -limit, limit);
            if (seconds > linear) step += (delta - step) * -std::expm1(-(seconds - linear) / response);
            return std::fmod(angle + step + 360., 360.);
        }
    };
    std::vector<Knot> knots;
};
