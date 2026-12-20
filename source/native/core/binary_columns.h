#pragma once

#include <cmath>
#include <istream>
#include <ostream>
#include <type_traits>

namespace binary_columns {
template<class Values>
bool read(std::istream& input, Values& values) {
    using Value = typename Values::value_type;
    static_assert(std::is_trivially_copyable_v<Value>);
    return bool(input.read(reinterpret_cast<char*>(values.data()), sizeof(Value) * values.size()));
}

template<class Values>
void write(std::ostream& output, const Values& values) {
    using Value = typename Values::value_type;
    static_assert(std::is_trivially_copyable_v<Value>);
    output.write(reinterpret_cast<const char*>(values.data()), sizeof(Value) * values.size());
}

inline bool valid_count(double count, double maximum) {
    return count >= 0 && count <= maximum && count == std::floor(count);
}
} // namespace binary_columns
