#include "trajectory_fit.h"
#include "geography.h"
#include "location_dataset.h"
#include "trajectory_columns.h"
#include "trajectory_seed.h"
#include "trajectory_solver.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <iostream>
#include <iterator>
#include <limits>
#include <optional>
#include <vector>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

namespace {
constexpr double radians = geography::radians_per_degree;
constexpr double metres = geography::spherical_earth_radius_metres * radians;
constexpr int context_seconds = 4;
using Position = std::array<double, 2>;
struct Fix { double time; Position position; double altitude; double has_altitude; };
struct Attitude { double time; double yaw; };
struct Stop { double start, end; Position position; };
struct Calibration { double sign; double offset; double weight; };
struct Basis { std::size_t index; std::array<double, 4> weights; std::array<double, 4> derivative; };

std::optional<double> nearest_yaw(const std::vector<Attitude>& attitude, double time) {
    if (attitude.empty()) return {};
    auto right = std::lower_bound(attitude.begin(), attitude.end(), time,
                                  [](const Attitude& sample, double t) { return sample.time < t; });
    if (right == attitude.end()) --right;
    const auto left = right == attitude.begin() ? right : right - 1;
    const auto nearest = std::abs(left->time - time) <= std::abs(right->time - time) ? left : right;
    if (std::abs(nearest->time - time) > .25) return {};
    return nearest->yaw;
}

using FittedPoint = std::array<double, 5>;

template<class T>
auto upper(const std::vector<T>& points, double time) {
    return std::upper_bound(points.begin(), points.end(), time,
                            [](double t, const T& point) { return t < point.time; });
}

Fix seed_at(const std::vector<Fix>& seeds, double time) {
    const auto right = upper(seeds, time);
    const auto& a = *(right == seeds.begin() ? right : right - 1);
    const auto& b = *(right == seeds.end() ? right - 1 : right);
    const auto ratio = b.time > a.time ? std::clamp((time - a.time) / (b.time - a.time), 0., 1.) : 0.;
    return {time, {a.position[0] + ratio * (b.position[0] - a.position[0]),
                   a.position[1] + ratio * (b.position[1] - a.position[1])},
            a.altitude + ratio * (b.altitude - a.altitude), a.has_altitude && b.has_altitude ? 1. : 0.};
}

Basis basis(double time, int first_knot) {
    const auto cell = std::floor(time);
    const auto u = time - cell, u2 = u * u, u3 = u2 * u, v = 1 - u;
    return {static_cast<std::size_t>(2 * (cell - first_knot - 1)),
            {v*v*v/6, (4-6*u2+3*u3)/6, (1+3*u+3*u2-3*u3)/6, u3/6},
            {-.5*v*v, -2*u+1.5*u2, .5+u-1.5*u2, .5*u2}};
}

std::array<double, 8> axis(const std::array<double, 4>& values, double east, double north) {
    std::array<double, 8> result;
    for (std::size_t i = 0; i < values.size(); ++i) {
        result[2*i] = values[i] * east;
        result[2*i+1] = values[i] * north;
    }
    return result;
}

double evaluate(const std::vector<double>& coefficients, std::size_t start, const std::array<double, 8>& values) {
    double result = 0;
    for (std::size_t i = 0; i < values.size(); ++i) result += values[i] * coefficients[start+i];
    return result;
}

std::optional<double> yaw_at(const std::vector<Attitude>& attitude, double time) {
    const auto b = upper(attitude, time);
    if (b == attitude.begin()) return {};
    const auto a = b - 1;
    if (a->time == time) return a->yaw;
    if (b == attitude.end() || b->time - a->time > .25) return {};
    return a->yaw + geography::wrap_radians(b->yaw-a->yaw) * (time-a->time) / (b->time-a->time);
}

std::optional<Calibration> calibrate(const std::vector<Attitude>& attitude,
                                     std::vector<Fix>::const_iterator first, std::vector<Fix>::const_iterator last) {
    if (first == last) return {};
    std::array<double, 2> x{}, y{};
    double sum = 0;
    int count = 0;
    for (auto b = first + 1; b < last; ++b) {
        const auto a = b - 1;
        const double duration = b->time-a->time;
        const double east = b->position[0]-a->position[0], north = b->position[1]-a->position[1];
        if (duration < 1 || std::hypot(east,north)/duration < .75) continue;
        const auto lower = upper(attitude,a->time), upper_fix = upper(attitude,b->time);
        if (upper_fix-lower < 2 || lower->time-a->time > .25 || b->time-(upper_fix-1)->time > .25) continue;
        double dx = 0, dy = 0, covered = 0;
        for (auto sample = lower+1; sample < upper_fix; ++sample) {
            const auto previous = sample - 1;
            const double dt = sample->time-previous->time;
            if (dt > .25) continue;
            const auto yaw = previous->yaw + geography::wrap_radians(sample->yaw-previous->yaw)/2;
            dx += std::cos(yaw)*dt; dy += std::sin(yaw)*dt; covered += dt;
        }
        const double coherence = std::hypot(dx,dy)/duration;
        if (covered/duration < .85 || coherence < .35) continue;
        const auto course = std::atan2(east,north), camera = std::atan2(dy,dx);
        const double weight = coherence*std::min(duration,10.);
        for (int sign = 0; sign < 2; ++sign) {
            const double offset = course - (2*sign-1)*camera;
            x[sign] += std::cos(offset)*weight;
            y[sign] += std::sin(offset)*weight;
        }
        sum += weight;
        ++count;
    }
    if (!count) return {};
    const double negative = std::hypot(x[0],y[0])/sum, positive = std::hypot(x[1],y[1])/sum;
    const int best = positive > negative+.03 ? 1 : 0;
    const double agreement = best ? positive : negative;
    if (agreement < .65) return {};
    return Calibration{best ? 1. : -1., std::atan2(y[best],x[best]), std::min(1.,count/3.)*agreement};
}

struct Fit {
    int first_knot, constraints;
    std::vector<double> coefficients;

    Position at(double time) const {
        const auto b = basis(time, first_knot);
        return {evaluate(coefficients,b.index,axis(b.weights,1,0)), evaluate(coefficients,b.index,axis(b.weights,0,1))};
    }
};

Fit fit_interval(double start, double end, const std::vector<Fix>& anchors,
                  const std::vector<Fix>& seeds, const std::vector<Attitude>& attitude) {
    const int first_knot = static_cast<int>(std::floor(start))-1, last_knot = static_cast<int>(std::ceil(end))+2;
    std::vector<double> seed((last_knot-first_knot+1)*2);
    std::vector<TrajectoryConstraint> rows;
    for (int time = first_knot; time <= last_knot; ++time) {
        const auto position = seed_at(seeds,time).position;
        const auto index = static_cast<std::size_t>(2*(time-first_knot));
        for (std::size_t component = 0; component < 2; ++component) {
            seed[index+component] = position[component];
            rows.push_back({index+component,1,{1},position[component],.015,0});
            if (time >= first_knot+2) rows.push_back({index+component-4,5,{1,0,-2,0,1},0,.5,0});
        }
    }
    const auto first = std::lower_bound(anchors.begin(), anchors.end(), start,
                                        [](const Fix& point, double time) { return point.time < time; });
    const auto last = upper(anchors,end);
    for (auto fix = first; fix < last; ++fix) {
        const auto b = basis(fix->time,first_knot);
        rows.push_back({b.index,8,axis(b.weights,1,0),fix->position[0],15,4});
        rows.push_back({b.index,8,axis(b.weights,0,1),fix->position[1],15,4});
    }
    int constraints = 0;
    if (!attitude.empty()) {
        const auto global_calibration = calibrate(attitude, first, last);
        // Calibrate against nearby GPS fixes, but add every constraint to the
        // same system. Each timestamp belongs to exactly one calibration span.
        constexpr double calibration_step = 240;
        constexpr double calibration_context = 30;
        for (double left = start; left <= end; left += calibration_step) {
            const double right = left + calibration_step;
            const auto local_first = std::lower_bound(first, last, left - calibration_context,
                [](const Fix& fix, double time) { return fix.time < time; });
            const auto local_last = std::upper_bound(local_first, last, right + calibration_context,
                [](double time, const Fix& fix) { return time < fix.time; });
            auto calibration = calibrate(attitude, local_first, local_last);
            if (!calibration) calibration = global_calibration;
            if (!calibration) continue;
            for (double time = std::ceil(left); time < right && time <= end; ++time) {
                const auto yaw = yaw_at(attitude,time), before = yaw_at(attitude,time-.5), after = yaw_at(attitude,time+.5);
                if (!yaw || !before || !after || std::abs(geography::wrap_radians(*after-*before)) > 1.2) continue;
                const auto b = basis(time,first_knot);
                const auto east = evaluate(seed,b.index,axis(b.derivative,1,0));
                const auto north = evaluate(seed,b.index,axis(b.derivative,0,1));
                const auto heading = *yaw*calibration->sign + calibration->offset;
                const auto sin = std::sin(heading), cos = std::cos(heading);
                const auto forward = east*sin+north*cos;
                if (std::hypot(east,north) < .75 || forward < -2) continue;
                rows.push_back({b.index,8,axis(b.derivative,cos,-sin),0,7*calibration->weight,3});
                rows.push_back({b.index,8,axis(b.derivative,sin,cos),std::max(0.,forward),.12,0});
                ++constraints;
            }
        }
    }
    auto fit = solve_trajectory_band(rows,seed);
    return {first_knot,fit.fitted ? constraints : 0,std::move(fit.coefficients)};
}

template<std::size_t N>
bool read_numbers(std::istream& input, std::array<double,N>& numbers) {
    return bool(input.read(reinterpret_cast<char*>(numbers.data()), sizeof(double)*N));
}

template<std::size_t N>
void write_numbers(std::ostream& output, const std::array<double,N>& numbers) {
    output.write(reinterpret_cast<const char*>(numbers.data()), sizeof(double)*N);
}

bool valid_count(double count, double limit) {
    return count >= 1 && count <= limit && count == std::floor(count);
}

bool read_fixes(std::istream& input, std::vector<GpsFix>& fixes, std::size_t count) {
    fixes.reserve(count);
    for (std::size_t i = 0; i < count; ++i) {
        std::array<double,5> row;
        if (!read_numbers(input, row) || !std::isfinite(row[0]) || !std::isfinite(row[1]) || !std::isfinite(row[2]) ||
            std::abs(row[1]) > 180 || std::abs(row[2]) > 90 ||
            (i && row[0] <= fixes.back().time)) return false;
        fixes.push_back({row[0],row[1],row[2],row[3],row[4]});
    }
    return true;
}
} // namespace

int fit_trajectory(std::istream& input, std::ostream& output, const LocationColumns* source,
                   const std::function<bool(std::size_t, std::size_t)>& progress) {
    std::array<double, 5> header;
    if (!read_numbers(input, header)) return 2;
    const auto [version,first_time,end,rate,anchor_count] = header;
    const double start = first_time, duration = end-start;
    if (version != 3 || !std::isfinite(start) || !(duration > 0 && duration <= 49992) ||
        !valid_count(rate,60) || (!source && !valid_count(anchor_count,100000))) return 2;
    std::vector<GpsFix> fixes;
    if (source) {
        const auto range = trajectory_input_range(source->timestamps, start, duration);
        if (range[1] - range[0] > 100000) return 2;
        for (auto index = static_cast<std::size_t>(range[0]); index < range[1]; ++index) {
            const auto time = source->timestamps[index] / 1000;
            if (!fixes.empty() && time <= fixes.back().time) continue;
            // The media alignment fit has always used position-only GPS fixes.
            fixes.push_back({time, source->coordinates[index * 2], source->coordinates[index * 2 + 1], 0, 0});
        }
        if (fixes.empty()) return 3;
    } else if (!read_fixes(input, fixes, static_cast<std::size_t>(anchor_count))) return 2;
    std::vector<Attitude> attitude;
    std::array<double,5> orientation;
    for (std::size_t count = 0; read_numbers(input, orientation); ++count) {
        if (count == 4'000'000) return 2;
        const auto [time,w,x,y,z] = orientation;
        const auto length = std::hypot(std::hypot(w,x), std::hypot(y,z));
        if (!(length > 1e-8) || !std::isfinite(length) || !std::isfinite(time)) continue;
        attitude.push_back({time,std::atan2(2*(w*z+x*y),length*length-2*(y*y+z*z))});
    }
    if (!input.eof() || input.gcount() != 0) return 2;
    std::stable_sort(attitude.begin(), attitude.end(),
                     [](const Attitude& a, const Attitude& b) { return a.time < b.time; });

    GpsSeeds baseline;
    if (!build_gps_seeds(fixes,start,end,baseline)) return 3;
    const double longitude = fixes.front().lon, latitude = fixes.front().lat;
    const double longitude_scale = metres*std::max(.001,std::cos(latitude*radians));
    const auto project = [&](const GpsFix& fix) -> Fix {
        return {fix.time-start,{geography::wrap_radians((fix.lon-longitude)*radians)/radians*longitude_scale,
                               (fix.lat-latitude)*metres},fix.altitude,fix.has_altitude};
    };
    std::vector<Fix> anchors, seeds;
    anchors.reserve(fixes.size());
    std::transform(fixes.begin(),fixes.end(),std::back_inserter(anchors),project);
    std::vector<Stop> stops;
    for (std::size_t i = 1; i < anchors.size(); ++i) {
        const auto& a = anchors[i-1];
        const auto& b = anchors[i];
        if (a.position != b.position) continue;
        if (!stops.empty() && stops.back().end == a.time) stops.back().end = b.time;
        else stops.push_back({a.time, b.time, a.position});
    }
    seeds.reserve(anchors.size()+baseline.points.size());
    std::vector<Fix> projected;
    projected.reserve(baseline.points.size());
    std::transform(baseline.points.begin(),baseline.points.end(),std::back_inserter(projected),project);
    std::merge(anchors.begin(),anchors.end(),projected.begin(),projected.end(),std::back_inserter(seeds),
               [](const Fix& a, const Fix& b) { return a.time < b.time; });
    const auto fit = fit_interval(-context_seconds, duration + context_seconds, anchors, seeds, attitude);
    if (progress && !progress(1, 1)) return 4;
    const auto steps = static_cast<int>(std::ceil(duration*rate));
    const auto context_steps = static_cast<int>(context_seconds*rate);
    write_numbers(output, std::array<double,8>{3,static_cast<double>(steps+1),static_cast<double>(2*context_steps),
                  1.,static_cast<double>(fit.constraints),
                  static_cast<double>(baseline.corrected),static_cast<double>(baseline.smoothed),static_cast<double>(baseline.bridged)});
    const auto sample_point = [&](double time) -> FittedPoint {
        const auto seed = seed_at(seeds,time);
        auto position = fit.at(time);
        const auto next = std::lower_bound(stops.begin(), stops.end(), time,
            [](const Stop& stop, double t) { return stop.end < t; });
        if (next != stops.end() && time >= next->start) {
            position = next->position;
        } else {
            // Match the shape-preserving GPS seed at the edges of a stop.
            // Blend over one knot to avoid a position jump at arrival or departure.
            double distance = next == stops.end() ? 1. : next->start - time;
            if (next != stops.begin()) distance = std::min(distance, time - (next-1)->end);
            if (distance < 1.) {
                const auto weight = distance*distance*(3-2*distance);
                for (std::size_t axis = 0; axis < position.size(); ++axis) {
                    position[axis] = seed.position[axis] + weight * (position[axis] - seed.position[axis]);
                }
            }
        }
        const auto [east,north] = position;
        return {start+time,geography::wrap_radians((longitude+east/longitude_scale)*radians)/radians,
                std::clamp(latitude+north/metres,-90.,90.),seed.altitude,seed.has_altitude};
    };
    const auto emit = [&](double time) {
        const auto point = sample_point(time);
        const auto yaw = nearest_yaw(attitude, time);
        const auto heading = yaw ? std::fmod(geography::wrap_radians(*yaw) / radians + 360, 360.)
                                 : std::numeric_limits<double>::quiet_NaN();
        write_numbers(output, std::array<double,6>{point[0],point[1],point[2],point[3],point[4],heading});
    };
    for (int step = 0; step < context_steps; ++step) emit(-context_seconds+step/rate);
    for (int step = 0; step <= steps; ++step) emit(duration*step/steps);
    for (int step = 1; step <= context_steps; ++step) emit(duration+step/rate);
    return output ? 0 : 1;
}

int fit_trajectory_stream() {
    const unsigned short endian = 1;
    if (sizeof(double) != 8 || !std::numeric_limits<double>::is_iec559 ||
        *reinterpret_cast<const unsigned char*>(&endian) != 1) return 3;
#ifdef _WIN32
    if (_setmode(_fileno(stdin),_O_BINARY) == -1 || _setmode(_fileno(stdout),_O_BINARY) == -1) return 1;
#endif
    std::ios::sync_with_stdio(false);
    return fit_trajectory(std::cin, std::cout, nullptr, [](std::size_t done, std::size_t total) {
        std::clog << "progress " << done << ' ' << total << std::endl;
        return true;
    });
}
