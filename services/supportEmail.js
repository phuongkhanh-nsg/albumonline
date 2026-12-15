function isValidSupportEmail(value) {
  return typeof value === 'string' && value.length <= 120
    && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,63}$/.test(value)
    && !value.includes('..');
}

module.exports = { isValidSupportEmail };
