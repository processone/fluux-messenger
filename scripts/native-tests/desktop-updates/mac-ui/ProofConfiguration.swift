import Foundation

enum ProofConfigurationError: Error { case invalid }

func proofConfiguration(_ json: String?) throws -> [String: String] {
    guard let json,
          let config = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: String] else {
        throw ProofConfigurationError.invalid
    }
    return config
}
