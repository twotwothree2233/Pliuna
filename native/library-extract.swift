import Foundation
import PDFKit
import Vision

let input = FileHandle.standardInput.readDataToEndOfFile()
let mode = CommandLine.arguments[1]
var pages = [String]()
var bytes = 0

func recognize(_ image: CGImage) -> String {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    do { try VNImageRequestHandler(cgImage: image).perform([request]) }
    catch { exit(4) }
    return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
}

if mode == "image" {
    guard let source = CGImageSourceCreateWithData(input as CFData, nil),
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: 2400, kCGImageSourceCreateThumbnailWithTransform: true] as CFDictionary) else { exit(2) }
    pages.append(recognize(image))
} else {
    guard input.prefix(1024).range(of: Data("%PDF-".utf8)) != nil, let document = PDFDocument(data: input), !document.isLocked, document.pageCount > 0 else { exit(2) }
    if document.pageCount > 200 { exit(3) }
    for index in 0..<document.pageCount {
        autoreleasepool {
            guard let page = document.page(at: index) else { exit(2) }
            var text = page.string ?? ""
            if mode == "ocr" {
                let preview = page.thumbnail(of: CGSize(width: 1800, height: 1800), for: .cropBox)
                guard let image = preview.cgImage(forProposedRect: nil, context: nil, hints: nil) else { exit(4) }
                text = recognize(image)
            }
            bytes += text.utf8.count
            if bytes > 4194304 { exit(3) }
            pages.append(text)
        }
    }
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: pages))
