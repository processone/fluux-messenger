import Foundation

@main
struct ProofConfigurationRegression {
    static func main() {
        do {
            let config = try proofConfiguration(ProcessInfo.processInfo.environment["FLUUX_PROOF_CONFIG_JSON"])
            let output = try JSONSerialization.data(withJSONObject: config, options: [.sortedKeys])
            FileHandle.standardOutput.write(output)
        } catch {
            exit(1)
        }
    }
}
