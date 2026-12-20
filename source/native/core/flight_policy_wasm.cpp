#include <cstddef>

// Airport lookup runs in the desktop layer. These rules consume its distance evidence.
extern "C" int flight_airport_confidence(double distance_km, double search_radius_km, double high_confidence_km) {
    if (!(distance_km <= search_radius_km)) return 0;
    return distance_km <= high_confidence_km ? 2 : 1;
}

extern "C" bool flight_accept_trip(double duration_ms, double displacement_km, double motion_consistency,
                                    bool airport_evidence, double min_duration_ms, double min_displacement_km,
                                    double min_motion_consistency) {
    return !(duration_ms < min_duration_ms ||
             (displacement_km < min_displacement_km && !airport_evidence) ||
             motion_consistency < min_motion_consistency);
}

// Each candidate stores [start, end, departure airport id, arrival airport id].
// Airport id zero means no high-confidence match. One represents an empty code.
extern "C" void flight_select_untracked(double* intervals, std::size_t tracked_count,
                                        const double* candidates, std::size_t count, unsigned char* accepted) {
    auto interval_count = tracked_count;
    for (std::size_t i = 0; i < count; ++i) {
        const auto* candidate = candidates + i * 4;
        accepted[i] = 0;
        if (candidate[2] <= 1 || candidate[3] == 0 || candidate[2] == candidate[3]) continue;

        bool overlaps = false;
        for (std::size_t j = 0; j < interval_count; ++j) {
            if (candidate[0] <= intervals[j * 2 + 1] && candidate[1] >= intervals[j * 2]) {
                overlaps = true;
                break;
            }
        }
        if (overlaps) continue;
        intervals[interval_count * 2] = candidate[0];
        intervals[interval_count * 2 + 1] = candidate[1];
        ++interval_count;
        accepted[i] = 1;
    }
}
