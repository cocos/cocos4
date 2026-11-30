// Offline training for the original fixed Cornell Box neural light demo.
// Build on macOS with: c++ -std=c++17 -O3 -framework Accelerate train_model.cpp -o train_model
// Run: ./train_model <existing output directory>

#define ACCELERATE_NEW_LAPACK // Select the non-deprecated Accelerate CBLAS declarations.
#include <Accelerate/Accelerate.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <limits>
#include <numeric>
#include <random>
#include <stdexcept>
#include <string>
#include <vector>

namespace {
constexpr int Grid = 8;
constexpr int Surfaces = 15;
constexpr int Patches = Surfaces * Grid * Grid;
constexpr int Outputs = Patches * 3;
constexpr int Input = 3;
constexpr int Width = 32;
constexpr int TrainingSamples = 1280;
constexpr int HoldoutSamples = 64;
constexpr int IndirectBounces = 5;
constexpr int Epochs = 1000;
constexpr int BatchSize = 32;
constexpr unsigned Seed = 1818;
constexpr float Pi = 3.14159265358979323846f;
constexpr float SampleLampRadius = 0.06f;

struct Vec3 {
    float x;
    float y;
    float z;
};

Vec3 operator+(Vec3 a, Vec3 b) { return {a.x + b.x, a.y + b.y, a.z + b.z}; }
Vec3 operator-(Vec3 a, Vec3 b) { return {a.x - b.x, a.y - b.y, a.z - b.z}; }
Vec3 operator*(Vec3 v, float s) { return {v.x * s, v.y * s, v.z * s}; }
float dot(Vec3 a, Vec3 b) { return a.x * b.x + a.y * b.y + a.z * b.z; }

struct Box {
    Vec3 min;
    Vec3 max;
};

constexpr Box Boxes[] = {
    {{-0.68f, 0.0f, -0.53f}, {-0.14f, 0.82f, 0.07f}},
    {{0.12f, 0.0f, -0.05f}, {0.67f, 0.43f, 0.52f}},
};
constexpr Vec3 White{0.72f, 0.71f, 0.65f};
constexpr Vec3 Red{0.63f, 0.065f, 0.045f};
constexpr Vec3 Green{0.12f, 0.55f, 0.105f};
constexpr Vec3 LightMin{-0.86f, 0.91f, -0.86f};
constexpr Vec3 LightMax{0.86f, 1.90f, 0.86f};

struct Surface {
    Vec3 origin;
    Vec3 u;
    Vec3 v;
    Vec3 normal;
    Vec3 albedo;
};

std::array<Surface, Surfaces> surfaces() {
    constexpr Vec3 xSpan{2.0f, 0.0f, 0.0f};
    constexpr Vec3 ySpan{0.0f, 2.0f, 0.0f};
    constexpr Vec3 zSpan{0.0f, 0.0f, 2.0f};
    std::array<Surface, Surfaces> result{{
        {{-1, 0, -1}, xSpan, zSpan, {0, 1, 0}, White},
        {{-1, 2, -1}, xSpan, zSpan, {0, -1, 0}, White},
        {{-1, 0, -1}, xSpan, ySpan, {0, 0, 1}, White},
        {{-1, 0, -1}, zSpan, ySpan, {1, 0, 0}, Red},
        {{1, 0, -1}, zSpan, ySpan, {-1, 0, 0}, Green},
    }};
    int next = 5;
    for (const auto &box : Boxes) {
        const Vec3 size = box.max - box.min;
        const Vec3 x{size.x, 0, 0};
        const Vec3 y{0, size.y, 0};
        const Vec3 z{0, 0, size.z};
        result[next++] = {box.min, z, y, {-1, 0, 0}, White};
        result[next++] = {box.min + x, z, y, {1, 0, 0}, White};
        result[next++] = {box.min + y, x, z, {0, 1, 0}, White};
        result[next++] = {box.min, x, y, {0, 0, -1}, White};
        result[next++] = {box.min + z, x, y, {0, 0, 1}, White};
    }
    return result;
}

bool axisIntersection(float start, float delta, float low, float high, float &near, float &far) {
    if (std::abs(delta) < 1e-8f) {
        return start >= low && start <= high;
    }
    float a = (low - start) / delta;
    float b = (high - start) / delta;
    if (a > b) {
        std::swap(a, b);
    }
    near = std::max(near, a);
    far = std::min(far, b);
    return near < far;
}

bool occluded(Vec3 start, Vec3 finish) {
    const Vec3 ray = finish - start;
    for (const auto &box : Boxes) {
        float near = 0;
        float far = 1;
        if (axisIntersection(start.x, ray.x, box.min.x, box.max.x, near, far)
            && axisIntersection(start.y, ray.y, box.min.y, box.max.y, near, far)
            && axisIntersection(start.z, ray.z, box.min.z, box.max.z, near, far)) {
            return true;
        }
    }
    return false;
}

bool coveredFloor(Vec3 position) {
    for (const auto &box : Boxes) {
        if (position.x > box.min.x && position.x < box.max.x
            && position.z > box.min.z && position.z < box.max.z) {
            return true;
        }
    }
    return false;
}

struct Patch {
    std::array<Vec3, 4> points{};
    Vec3 normal{};
    std::array<float, 3> albedo{};
    float area = 0;
    int count = 0;
};

std::vector<Patch> samplePatches() {
    std::vector<Patch> result;
    result.reserve(Patches);
    for (const auto &surface : surfaces()) {
        for (int v = 0; v < Grid; ++v) {
            for (int u = 0; u < Grid; ++u) {
                Patch patch;
                patch.normal = surface.normal;
                patch.albedo = {surface.albedo.x, surface.albedo.y, surface.albedo.z};
                for (float offsetV : {0.25f, 0.75f}) {
                    for (float offsetU : {0.25f, 0.75f}) {
                        const Vec3 position = surface.origin + surface.u * ((u + offsetU) / Grid)
                            + surface.v * ((v + offsetV) / Grid);
                        if (result.size() < Grid * Grid && coveredFloor(position)) {
                            continue;
                        }
                        // Offset both ray endpoints toward their exposed sides.
                        patch.points[patch.count++] = position + surface.normal * 0.0002f;
                    }
                }
                const float faceArea = std::sqrt(dot(surface.u, surface.u) * dot(surface.v, surface.v));
                patch.area = faceArea * patch.count / (4 * Grid * Grid);
                result.push_back(patch);
            }
        }
    }
    return result;
}

// formFactors[receiver][emitter] maps diffuse outgoing radiance at one patch
// to incident irradiance / pi at another. Albedo is applied separately.
std::vector<float> formFactors(const std::vector<Patch> &patches) {
    std::vector<float> factors(Patches * Patches);
    for (int i = 0; i < Patches; ++i) {
        const Patch &receiver = patches[i];
        for (int j = i + 1; j < Patches; ++j) {
            const Patch &emitter = patches[j];
            if (receiver.count == 0 || emitter.count == 0 || i / (Grid * Grid) == j / (Grid * Grid)) {
                continue;
            }
            float exchange = 0;
            for (int a = 0; a < receiver.count; ++a) {
                for (int b = 0; b < emitter.count; ++b) {
                    const Vec3 direction = emitter.points[b] - receiver.points[a];
                    const float receive = dot(receiver.normal, direction);
                    const float emit = -dot(emitter.normal, direction);
                    if (receive > 0 && emit > 0 && !occluded(receiver.points[a], emitter.points[b])) {
                        const float d2 = dot(direction, direction);
                        exchange += receive * emit / (Pi * d2 * d2);
                    }
                }
            }
            exchange /= receiver.count * emitter.count;
            factors[i * Patches + j] = exchange * emitter.area;
            factors[j * Patches + i] = exchange * receiver.area;
        }
    }

    // Preserve reciprocity while bounding quadrature overshoot near shared edges.
    std::array<float, Patches> rowGain{};
    for (int patch = 0; patch < Patches; ++patch) {
        const float *row = factors.data() + patch * Patches;
        const float total = std::accumulate(row, row + Patches, 0.0f);
        rowGain[patch] = std::max(1.0f, total);
    }
    for (int receiver = 0; receiver < Patches; ++receiver) {
        for (int emitter = 0; emitter < Patches; ++emitter) {
            factors[receiver * Patches + emitter] /= std::max(rowGain[receiver], rowGain[emitter]);
        }
    }
    return factors;
}

float directDiffuse(const Patch &patch, Vec3 light) {
    if (patch.count == 0) {
        return 0;
    }
    float total = 0;
    for (int sample = 0; sample < patch.count; ++sample) {
        const Vec3 position = patch.points[sample];
        const Vec3 ray = light - position;
        const float distance2 = dot(ray, ray);
        const float angle = dot(patch.normal, ray);
        if (angle > 0 && !occluded(position, light)) {
            total += angle / (Pi * std::sqrt(distance2) * (distance2 + SampleLampRadius * SampleLampRadius));
        }
    }
    return total / patch.count;
}

std::vector<float> referenceIndirect(const std::vector<Patch> &patches, const std::vector<Vec3> &lights) {
    const auto factors = formFactors(patches);
    const int rows = static_cast<int>(lights.size()) * 3;
    std::vector<float> incoming(rows * Patches);
    std::vector<float> outgoing(rows * Patches);
    std::vector<float> result(lights.size() * Outputs);
    for (size_t light = 0; light < lights.size(); ++light) {
        for (int patch = 0; patch < Patches; ++patch) {
            const auto &material = patches[patch];
            const float direct = directDiffuse(material, lights[light]);
            for (int channel = 0; channel < 3; ++channel) {
                incoming[(light * 3 + channel) * Patches + patch] = direct * material.albedo[channel];
            }
        }
    }
    for (int bounce = 0; bounce < IndirectBounces; ++bounce) {
        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans, rows, Patches, Patches, 1.0f,
                    incoming.data(), Patches, factors.data(), Patches, 0.0f, outgoing.data(), Patches);
        for (int row = 0; row < rows; ++row) {
            const int light = row / 3;
            const int channel = row % 3;
            for (int patch = 0; patch < Patches; ++patch) {
                const int address = row * Patches + patch;
                outgoing[address] *= patches[patch].albedo[channel];
                result[light * Outputs + patch * 3 + channel] += outgoing[address];
            }
        }
        incoming.swap(outgoing);
    }

    // Fully covered cells never emit or receive. Fill their texture lookup
    // values after simulation so bilinear display sampling has no dark seams.
    for (int cell = 0; cell < Grid * Grid; ++cell) {
        if (patches[cell].count > 0) {
            continue;
        }
        int nearest = -1;
        int closestDistance = Grid * Grid;
        for (int test = 0; test < Grid * Grid; ++test) {
            if (patches[test].count == 0) {
                continue;
            }
            const int u = cell % Grid - test % Grid;
            const int v = cell / Grid - test / Grid;
            const int distance = u * u + v * v;
            if (distance < closestDistance) {
                nearest = test;
                closestDistance = distance;
            }
        }
        for (size_t light = 0; light < lights.size(); ++light) {
            for (int channel = 0; channel < 3; ++channel) {
                result[light * Outputs + cell * 3 + channel] =
                    result[light * Outputs + nearest * 3 + channel];
            }
        }
    }
    return result;
}

float halton(int index, int base) {
    float factor = 1.0f;
    float value = 0.0f;
    while (index > 0) {
        factor /= base;
        value += factor * (index % base);
        index /= base;
    }
    return value;
}

Vec3 mixDomain(float x, float y, float z) {
    return {
        LightMin.x + (LightMax.x - LightMin.x) * x,
        LightMin.y + (LightMax.y - LightMin.y) * y,
        LightMin.z + (LightMax.z - LightMin.z) * z,
    };
}

std::vector<Vec3> samplingLights() {
    std::vector<Vec3> result;
    result.reserve(TrainingSamples + HoldoutSamples);
    // Ensure the boundary of the interactive domain has training examples.
    for (float x : {0.0f, 0.5f, 1.0f}) {
        for (float y : {0.0f, 0.5f, 1.0f}) {
            for (float z : {0.0f, 0.5f, 1.0f}) {
                result.push_back(mixDomain(x, y, z));
            }
        }
    }
    for (int index = 1; static_cast<int>(result.size()) < TrainingSamples; ++index) {
        result.push_back(mixDomain(halton(index, 2), halton(index, 3), halton(index, 5)));
    }
    result.insert(result.end(), {
        {0.0f, 1.56f, 0.24f},
        {-0.72f, 1.37f, -0.29f},
        {0.68f, 1.61f, 0.47f},
        {-0.41f, 1.10f, 0.65f},
    });
    std::mt19937 random(Seed + 1);
    std::uniform_real_distribution<float> unit(0, 1);
    while (static_cast<int>(result.size()) < TrainingSamples + HoldoutSamples) {
        const float x = unit(random);
        const float y = unit(random);
        const float z = unit(random);
        result.push_back(mixDomain(x, y, z));
    }
    return result;
}

struct Parameter {
    std::vector<float> value;
    std::vector<float> delta;
    std::vector<float> firstMoment;
    std::vector<float> secondMoment;

    explicit Parameter(int size) : value(size), delta(size), firstMoment(size), secondMoment(size) {}

    void update(float step, float beta1Power, float beta2Power) {
        for (size_t i = 0; i < value.size(); ++i) {
            firstMoment[i] = 0.9f * firstMoment[i] + 0.1f * delta[i];
            secondMoment[i] = 0.999f * secondMoment[i] + 0.001f * delta[i] * delta[i];
            const float first = firstMoment[i] / (1 - beta1Power);
            const float second = secondMoment[i] / (1 - beta2Power);
            value[i] -= step * first / (std::sqrt(second) + 1e-8f);
        }
    }
};

struct Layer {
    int in;
    int out;
    bool tanhActivation;
    Parameter weight;
    Parameter bias;
    std::vector<float> activation;
    std::vector<float> delta;

    Layer(int inputs, int outputs, bool activate, std::mt19937 &random)
        : in(inputs), out(outputs), tanhActivation(activate), weight(inputs * outputs), bias(outputs),
          activation(BatchSize * outputs), delta(BatchSize * outputs) {
        const float limit = std::sqrt(6.0f / (inputs + outputs));
        std::uniform_real_distribution<float> initialize(-limit, limit);
        for (float &element : weight.value) {
            element = initialize(random);
        }
    }

    void forward(const float *input, int rows) {
        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans, rows, out, in, 1.0f,
                    input, in, weight.value.data(), in, 0.0f, activation.data(), out);
        for (int row = 0; row < rows; ++row) {
            for (int col = 0; col < out; ++col) {
                float &value = activation[row * out + col];
                value += bias.value[col];
                if (tanhActivation) {
                    value = std::tanh(value);
                }
            }
        }
    }

    void backward(const float *input, float *previousDelta) {
        if (tanhActivation) {
            for (size_t i = 0; i < delta.size(); ++i) {
                delta[i] *= 1 - activation[i] * activation[i];
            }
        }
        std::fill(bias.delta.begin(), bias.delta.end(), 0);
        for (int row = 0; row < BatchSize; ++row) {
            for (int col = 0; col < out; ++col) {
                bias.delta[col] += delta[row * out + col];
            }
        }
        cblas_sgemm(CblasRowMajor, CblasTrans, CblasNoTrans, out, in, BatchSize, 1.0f,
                    delta.data(), out, input, in, 0.0f, weight.delta.data(), in);
        if (previousDelta) {
            cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, BatchSize, in, out, 1.0f,
                        delta.data(), out, weight.value.data(), in, 0.0f, previousDelta, in);
        }
    }
};

void writeVec3(std::ostream &file, Vec3 value) {
    file << '[' << value.x << ',' << value.y << ',' << value.z << ']';
}

void writeParameter(std::ostream &stream, const Parameter &parameter) {
    // The runtime format is explicitly little-endian float32.
    for (float value : parameter.value) {
        uint32_t bits;
        static_assert(sizeof(bits) == sizeof(value) && std::numeric_limits<float>::is_iec559);
        std::memcpy(&bits, &value, sizeof(value));
        for (int shift = 0; shift <= 24; shift += 8) {
            stream.put(static_cast<char>((bits >> shift) & 0xffu));
        }
    }
}

void run(const std::filesystem::path &directory) {
    const auto patches = samplePatches();
    const auto lights = samplingLights();
    std::fprintf(stderr, "Rendering patch-radiosity teacher for %zu lights...\n", lights.size());
    const auto targets = referenceIndirect(patches, lights);

    // Normalize each output so patch and color scale do not dominate training.
    // Fold the inverse transform into the last layer before export.
    std::vector<float> mean(Outputs);
    std::vector<float> scale(Outputs);
    std::vector<float> normalized(TrainingSamples * Outputs);
    for (int i = 0; i < Outputs; ++i) {
        for (int sample = 0; sample < TrainingSamples; ++sample) {
            mean[i] += targets[sample * Outputs + i] / TrainingSamples;
        }
        for (int sample = 0; sample < TrainingSamples; ++sample) {
            const float value = targets[sample * Outputs + i] - mean[i];
            normalized[sample * Outputs + i] = value;
            scale[i] += value * value / TrainingSamples;
        }
        scale[i] = std::max(0.015f, std::sqrt(scale[i]));
        for (int sample = 0; sample < TrainingSamples; ++sample) {
            normalized[sample * Outputs + i] /= scale[i];
        }
    }

    std::mt19937 random(Seed);
    Layer first(Input, Width, true, random);
    Layer second(Width, Width, true, random);
    Layer output(Width, Outputs, false, random);
    std::array<int, TrainingSamples> order{};
    std::iota(order.begin(), order.end(), 0);
    std::array<float, BatchSize * Input> positions{};
    float beta1Power = 1;
    float beta2Power = 1;
    std::fprintf(stderr, "Training %d → %d → %d → %d model...\n", Input, Width, Width, Outputs);
    for (int epoch = 0; epoch < Epochs; ++epoch) {
        std::shuffle(order.begin(), order.end(), random);
        const float learningRate = 0.0003f + 0.0022f * (1.0f + std::cos(Pi * epoch / Epochs)) * 0.5f;
        double loss = 0;
        for (int start = 0; start < TrainingSamples; start += BatchSize) {
            for (int row = 0; row < BatchSize; ++row) {
                const auto &light = lights[order[start + row]];
                positions[row * Input] = light.x;
                positions[row * Input + 1] = light.y - 1;
                positions[row * Input + 2] = light.z;
            }
            first.forward(positions.data(), BatchSize);
            second.forward(first.activation.data(), BatchSize);
            output.forward(second.activation.data(), BatchSize);
            for (int row = 0; row < BatchSize; ++row) {
                for (int i = 0; i < Outputs; ++i) {
                    const float expected = normalized[order[start + row] * Outputs + i];
                    const float error = output.activation[row * Outputs + i] - expected;
                    output.delta[row * Outputs + i] = error / (BatchSize * Outputs);
                    loss += error * error;
                }
            }
            output.backward(second.activation.data(), second.delta.data());
            second.backward(first.activation.data(), first.delta.data());
            first.backward(positions.data(), nullptr);
            beta1Power *= 0.9f;
            beta2Power *= 0.999f;
            for (Layer *layer : {&first, &second, &output}) {
                layer->weight.update(learningRate, beta1Power, beta2Power);
                layer->bias.update(learningRate, beta1Power, beta2Power);
            }
        }
        if ((epoch + 1) % 50 == 0 || epoch + 1 == Epochs) {
            std::fprintf(stderr, "Epoch %3d/%d, normalized train MSE %.6f\n", epoch + 1, Epochs,
                         loss / (TrainingSamples * Outputs));
        }
    }
    for (int i = 0; i < Outputs; ++i) {
        for (int j = 0; j < Width; ++j) {
            output.weight.value[i * Width + j] *= scale[i];
        }
        output.bias.value[i] = output.bias.value[i] * scale[i] + mean[i];
    }

    const auto predict = [&](Vec3 light) {
        const std::array<float, Input> position {light.x, light.y - 1, light.z};
        first.forward(position.data(), 1);
        second.forward(first.activation.data(), 1);
        output.forward(second.activation.data(), 1);
    };

    double squaredError = 0;
    double squaredTarget = 0;
    for (int sample = TrainingSamples; sample < TrainingSamples + HoldoutSamples; ++sample) {
        predict(lights[sample]);
        for (int i = 0; i < Outputs; ++i) {
            const float target = targets[sample * Outputs + i];
            const float value = std::max(0.0f, output.activation[i]);
            const float error = value - target;
            squaredError += error * error;
            squaredTarget += target * target;
        }
    }
    const double rmse = std::sqrt(squaredError / (HoldoutSamples * Outputs));
    const double relativeL2 = std::sqrt(squaredError / squaredTarget);
    if (!std::isfinite(rmse) || !std::isfinite(relativeL2)) {
        throw std::runtime_error("Training yielded invalid predictions");
    }
    std::fprintf(stderr, "Holdout linear RGB RMSE %.6f; relative L2 %.2f%%\n", rmse, 100 * relativeL2);

    std::ofstream weights(directory / "model.bin", std::ios::binary);
    for (const Layer *layer : {&first, &second, &output}) {
        writeParameter(weights, layer->weight);
        writeParameter(weights, layer->bias);
    }
    const auto length = weights.tellp();
    weights.close();
    if (!weights) {
        throw std::runtime_error("Could not write model.bin");
    }

    std::ofstream description(directory / "model.json");
    description << std::setprecision(9)
                << "{\n  \"format\": \"cornell-radiosity-mlp-f32le-v1\",\n"
                << "  \"layers\": [" << Input << ", " << Width << ", " << Width << ", " << Outputs << "],\n"
                << "  \"gridSize\": " << Grid << ",\n"
                << "  \"surfaceCount\": " << Surfaces << ",\n"
                << "  \"activation\": \"tanh\",\n"
                << "  \"weightsByteLength\": " << length << ",\n"
                << "  \"lightDomain\": { \"min\": ";
    writeVec3(description, LightMin);
    description << ", \"max\": ";
    writeVec3(description, LightMax);
    description << " },\n"
                << "  \"training\": {\n"
                << "    \"teacher\": \"diffuse patch radiosity with box visibility\",\n"
                << "    \"lightRadiantIntensity\": 1,\n"
                << "    \"softeningRadius\": " << SampleLampRadius << ",\n"
                << "    \"indirectBounces\": " << IndirectBounces << ",\n"
                << "    \"seed\": " << Seed << ",\n"
                << "    \"sampleCount\": " << TrainingSamples << ",\n"
                << "    \"holdoutCount\": " << HoldoutSamples << ",\n"
                << "    \"epochs\": " << Epochs << ",\n"
                << "    \"holdoutRmse\": " << rmse << ",\n"
                << "    \"holdoutRelativeL2\": " << relativeL2 << "\n"
                << "  },\n  \"validation\": [\n";
    constexpr std::array<int, 8> validationPatches{0, 45, 160, 230, 292, 486, 730, 959};
    for (int i = 0; i < 4; ++i) {
        const Vec3 light = lights[TrainingSamples + i];
        predict(light);
        if (i > 0) {
            description << ",\n";
        }
        description << "    { \"light\": ";
        writeVec3(description, light);
        description << ", \"patches\": [\n";
        for (size_t j = 0; j < validationPatches.size(); ++j) {
            const int patch = validationPatches[j];
            const float *rgb = output.activation.data() + patch * 3;
            if (j > 0) {
                description << ",\n";
            }
            description << "      { \"index\": " << patch << ", \"rgb\": ["
                        << rgb[0] << ',' << rgb[1] << ',' << rgb[2] << "] }";
        }
        description << "\n    ] }";
    }
    description << "\n  ]\n}\n";
    description.close();
    if (!description) {
        throw std::runtime_error("Could not write model.json");
    }
}
}

int main(int argc, char **argv) {
    if (argc != 2) {
        std::fprintf(stderr, "Usage: %s <existing output directory>\n", argv[0]);
        return 2;
    }
    try {
        run(argv[1]);
    } catch (const std::exception &error) {
        std::fprintf(stderr, "%s\n", error.what());
        return 1;
    }
    return 0;
}
